export type TermState = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface ContainerLike {
  replaceChildren(...nodes: unknown[]): void;
}

export interface TermLike {
  cols: number;
  rows: number;
  options: { fontSize?: number };
  open(el: ContainerLike): void;
  write(data: string): void;
  writeln(data: string): void;
  reset(): void;
  dispose(): void;
  focus?(): void;
  onResize(cb: () => void): void;
  onData(cb: (data: string) => void): void;
}

export interface FitLike {
  fit(): void;
}

export interface WsLike {
  readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface TerminalSessionOptions {
  url: () => string;
  container: ContainerLike;
  createTerm: () => { term: TermLike; fit: FitLike };
  createWs?: (url: string) => WsLike;
  onState: (state: TermState) => void;
  onReady?: (send: (payload: string) => void) => void;
  onClose?: (code: number) => void;
  pingIntervalMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRetries?: number;
}

const NON_RETRYABLE_CODES = new Set([4400, 4403, 4404]);
const WS_OPEN = 1;

/**
 * Manages one terminal tab's XTerm instance, FitAddon, WebSocket connection,
 * periodic keepalive pings, and exponential-backoff auto-reconnect.
 */
export class TerminalSession {
  private readonly url: () => string;
  private readonly container: ContainerLike;
  private readonly createTerm: () => { term: TermLike; fit: FitLike };
  private readonly createWs: (url: string) => WsLike;
  private readonly onState: (state: TermState) => void;
  private readonly onReady?: (send: (payload: string) => void) => void;
  private readonly onClose?: (code: number) => void;
  private readonly pingIntervalMs: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRetries: number;

  private term: TermLike | null = null;
  private fitAddon: FitLike | null = null;
  private ws: WsLike | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private disposed = false;
  private reconnectStopped = false;
  private focusOnOpen = false;

  constructor(opts: TerminalSessionOptions) {
    this.url = opts.url;
    this.container = opts.container;
    this.createTerm = opts.createTerm;
    this.createWs = opts.createWs ?? ((u) => new WebSocket(u) as unknown as WsLike);
    this.onState = opts.onState;
    this.onReady = opts.onReady;
    this.onClose = opts.onClose;
    this.pingIntervalMs = opts.pingIntervalMs ?? 25_000;
    this.baseDelayMs = opts.baseDelayMs ?? 1_000;
    this.maxDelayMs = opts.maxDelayMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 8;
  }

  /** Mount the terminal renderer and open the initial WebSocket connection. */
  start(): void {
    if (this.disposed) return;
    this.mountTerm();
    this.connect(false);
  }

  /** Dispose the current renderer and WebSocket, then mount a fresh terminal and reconnect. */
  reconnect(): void {
    if (this.disposed) return;
    this.clearReconnectTimer();
    this.attempt = 0;
    this.reconnectStopped = false;
    this.closeActiveSocket();
    this.mountTerm();
    this.focusOnOpen = true;
    this.connect(false);
  }

  /** Refit the terminal to its container without reconnecting. */
  fit(): void {
    try {
      this.fitAddon?.fit();
    } catch {
      /* hidden tab: refit on show */
    }
  }

  /** Update font size and refit. */
  setFontSize(px: number): void {
    if (!this.term) return;
    this.term.options.fontSize = px;
    this.fit();
  }

  /** Cancel any pending or future auto-reconnect attempts (e.g., when a seat is revoked/expired). */
  stopReconnect(): void {
    this.reconnectStopped = true;
    this.clearReconnectTimer();
  }

  /** Tear down timers, WebSocket, and XTerm instance permanently. */
  dispose(): void {
    this.disposed = true;
    this.reconnectStopped = true;
    this.clearReconnectTimer();
    this.closeActiveSocket();
    this.disposeTerm();
    this.container.replaceChildren();
  }

  private mountTerm(): void {
    this.disposeTerm();
    this.container.replaceChildren();
    const { term, fit } = this.createTerm();
    this.term = term;
    this.fitAddon = fit;
    term.open(this.container);
    this.fit();
    term.onResize(() => this.sendSize());
    // Drop xterm's automatic device-attributes replies (ESC [ ? / > ... c): tmux queries them on
    // attach, and when the reply races the prompt it would be echoed as junk like "0;276;0c".
    term.onData((d: string) => {
      if (/^\x1b\[[?>][\d;]*c$/.test(d)) return;
      if (this.ws?.readyState === WS_OPEN) {
        this.ws.send(JSON.stringify({ data: d }));
      }
    });
  }

  private disposeTerm(): void {
    const t = this.term;
    this.term = null;
    this.fitAddon = null;
    if (t) {
      try {
        t.dispose();
      } catch {
        /* already disposed */
      }
    }
  }

  private connect(isReconnect: boolean): void {
    if (this.disposed) return;
    this.closeActiveSocket();
    this.onState(isReconnect ? "reconnecting" : "connecting");
    const ws = this.createWs(this.url());
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || this.disposed) return;
      if (isReconnect) {
        // Reconnecting replays the server's scrollback ring; reset so lines don't duplicate.
        this.term?.reset();
      }
      this.attempt = 0;
      this.onState("connected");
      this.sendSize();
      this.startKeepalive(ws);
      if (this.focusOnOpen) {
        this.focusOnOpen = false;
        this.term?.focus?.();
      }
    };

    ws.onmessage = (e) => {
      if (this.ws !== ws || this.disposed) return;
      try {
        const m = JSON.parse(String(e.data));
        if (m.type === "pong") return;
        if (m.type === "ready") {
          this.onReady?.((payload) => {
            if (this.ws === ws && ws.readyState === WS_OPEN) ws.send(payload);
          });
        } else if (m.type === "data") {
          this.term?.write(m.data);
        } else if (m.type === "error") {
          this.term?.writeln(`\r\n[relay: ${m.error}]`);
        }
      } catch {
        this.term?.write(String(e.data));
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws || this.disposed) return;
      this.clearKeepalive();
      this.ws = null;
      const code = ev?.code ?? 1006;
      this.onClose?.(code);

      if (this.disposed || this.reconnectStopped || NON_RETRYABLE_CODES.has(code)) {
        this.onState("disconnected");
        if (code !== 4403) this.term?.writeln("\r\n[disconnected — hit ⟳ reconnect]");
        return;
      }

      if (this.attempt >= this.maxRetries) {
        this.onState("disconnected");
        this.term?.writeln("\r\n[disconnected — hit ⟳ reconnect]");
        return;
      }

      if (this.attempt === 0) {
        this.term?.writeln("\r\n[connection lost — reconnecting…]");
      }
      const delay = Math.min(this.baseDelayMs * 2 ** this.attempt, this.maxDelayMs);
      this.attempt++;
      this.onState("reconnecting");
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.disposed && !this.reconnectStopped) this.connect(true);
      }, delay);
    };

    ws.onerror = () => {
      if (this.ws !== ws || this.disposed) return;
    };
  }

  private sendSize(): void {
    if (this.ws?.readyState === WS_OPEN && this.term) {
      this.ws.send(JSON.stringify({ type: "resize", cols: this.term.cols, rows: this.term.rows }));
    }
  }

  private startKeepalive(ws: WsLike): void {
    this.clearKeepalive();
    this.pingTimer = setInterval(() => {
      if (this.ws === ws && ws.readyState === WS_OPEN) {
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, this.pingIntervalMs);
  }

  private clearKeepalive(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeActiveSocket(): void {
    this.clearKeepalive();
    const old = this.ws;
    this.ws = null;
    if (!old) return;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      old.close();
    } catch {
      /* already closed */
    }
  }
}
