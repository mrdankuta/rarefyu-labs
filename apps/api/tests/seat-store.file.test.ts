import { afterEach, beforeEach, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSeatsCache } from "../src/seats";
import { seatStoreContract } from "./seat-store-contract";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seat-store-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  resetSeatsCache();
});
afterEach(() => {
  delete process.env.SEATS_FILE;
  rmSync(dir, { recursive: true, force: true });
});

describe("seat store contract: file backend", () => seatStoreContract(() => {}));
