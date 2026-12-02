export const RING_MAX = 50 * 1024;

/**
 * Bounded string chunk ring buffer for terminal scrollback replay.
 * Avoids O(n) string concatenation and slicing on every emitted chunk.
 */
export class RingBuffer {
  private chunks: string[] = [];
  private head = 0;
  private totalLen = 0;

  constructor(readonly maxLen = RING_MAX) {}

  get length(): number {
    return this.totalLen;
  }

  push(text: string): void {
    if (!text || this.maxLen <= 0) return;
    if (text.length >= this.maxLen) {
      this.chunks = [text.slice(-this.maxLen)];
      this.head = 0;
      this.totalLen = this.maxLen;
      return;
    }
    this.chunks.push(text);
    this.totalLen += text.length;
    while (this.totalLen > this.maxLen && this.head < this.chunks.length) {
      const oldest = this.chunks[this.head]!;
      const excess = this.totalLen - this.maxLen;
      if (oldest.length <= excess) {
        this.totalLen -= oldest.length;
        this.chunks[this.head] = "";
        this.head++;
      } else {
        this.chunks[this.head] = oldest.slice(excess);
        this.totalLen -= excess;
        break;
      }
    }
    if (this.head > 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  read(): string {
    if (this.totalLen === 0) return "";
    if (this.head === 0 && this.chunks.length === 1) return this.chunks[0]!;
    return (this.head === 0 ? this.chunks : this.chunks.slice(this.head)).join("");
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.totalLen = 0;
  }
}
