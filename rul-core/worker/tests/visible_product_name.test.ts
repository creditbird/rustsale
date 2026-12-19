/**
 * RS #465: user-visible error messages of the Rul core must name the product "RSale", never the legacy "RustSale".
 *   RUSTSALE_RUL_WORKER_BIN=<built worker> bun test rul-core/worker/tests/visible_product_name.test.ts
 * (without the env var the worker is built with scripts/v4/build-rul-worker.sh).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");

type Json = Record<string, any>;

class Worker {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private nextId = 1;
  constructor(exe: string, cwd: string) {
    this.proc = Bun.spawn([exe], { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }
  private async line(): Promise<string> {
    const dec = new TextDecoder();
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        return l;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("worker closed stdout");
      this.buf += dec.decode(value);
    }
  }
  async raw(op: string, args: Json = {}): Promise<Json> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    const r = JSON.parse(await this.line());
    expect(r.id).toBe(id);
    return r;
  }
  close() {
    try { (this.proc.stdin as any).end(); } catch { /* already closed */ }
    this.proc.kill();
  }
}

let dir = "";
let worker: Worker;
let h = 0;

beforeAll(async () => {
  const exe =
    process.env.RUSTSALE_RUL_WORKER_BIN ||
    (await Bun.$`${BUILD_SCRIPT} ${mkdtempSync(join(tmpdir(), "rs-name-build-"))}`.text()).trim().split("\n").pop()!;
  dir = mkdtempSync(join(tmpdir(), "rs-name-"));
  worker = new Worker(exe, dir);
  const r = await worker.raw("db.open", { path: "name.db" });
  expect(r.err).toBeUndefined();
  h = r.ok.h;
});

afterAll(() => {
  worker?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("RS #465 visible product name", () => {
  test("settings.updateCurrency error says RSale", async () => {
    const r = await worker.raw("settings.updateCurrency", { h, base_currency: "JPY", exchange_rate: 25400 });
    const msg = JSON.stringify(r.err ?? r);
    expect(msg).toContain("Invalid currency 'JPY': RSale CRM currently only supports 'VND' and 'USD'");
    expect(msg).not.toContain("RustSale");
  });

  test("leads.validateCurrency error says RSale", async () => {
    const r = await worker.raw("leads.validateCurrency", { h, currency: "EUR" });
    const msg = JSON.stringify(r.err ?? r);
    expect(msg).toContain("Invalid currency 'EUR': RSale CRM currently only supports 'VND' and 'USD'");
    expect(msg).not.toContain("RustSale");
  });

  test("settings.setLanguage error says RSale", async () => {
    const r = await worker.raw("settings.setLanguage", { h, language: "fr" });
    const msg = JSON.stringify(r.err ?? r);
    expect(msg).toContain("Invalid language 'fr': RSale CRM supports 'vi' and 'en'");
    expect(msg).not.toContain("RustSale");
  });
});
