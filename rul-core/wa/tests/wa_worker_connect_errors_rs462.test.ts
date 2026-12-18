// RS #462: `whatsapp-login-error` names the stage that failed (Vietnamese, valid UTF-8, raw code kept) instead of one generic code.
//
// Run:
//   bun test rul-core/wa/tests/wa_worker_connect_errors_rs462.test.ts
//   RUSTSALE_WA_WORKER_BIN=/path/to/rustsale-wa-worker bun test rul-core/wa/tests/wa_worker_connect_errors_rs462.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveWaWorkerBin, spawnWaWorker } from "./mock_wa_edge";

let tmp = "";
let bin: string | null = null;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-wa-err-"));
  bin = resolveWaWorkerBin(path.join(tmp, "bin"));
  if (!bin) console.log("[wa_worker_connect_errors_rs462] no worker binary: skipping");
});
afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

async function loginError(env: Record<string, string>): Promise<string> {
  const dir = fs.mkdtempSync(path.join(tmp, "d-"));
  const w = spawnWaWorker(bin!, dir, env);
  try {
    w.send({ id: "q1", op: "conversationNetwork.startWhatsappQr", args: { attempt_id: "a1" } });
    const ev = await w.waitFor((m) => m.event === "whatsapp-login-error" && m.data?.attemptId === "a1", 12000);
    return String(ev.data.error);
  } finally {
    await w.close();
  }
}

async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

describe("RS #462 distinct connect errors", () => {
  test("TCP refused -> -60 with a Vietnamese reason", async () => {
    if (!bin) return;
    const port = await freePort();
    const err = await loginError({ RUSTSALE_WA_WS_HOST: "127.0.0.1", RUSTSALE_WA_WS_PORT: String(port) });
    expect(err).toContain("Không kết nối được tới máy chủ WhatsApp");
    expect(err).toEndWith("(-60)");
    expect(err).not.toContain("�");
  });

  test("a peer that does not speak TLS -> -61 with a TLS reason", async () => {
    if (!bin) return;
    const srv = net.createServer((s) => {
      s.write("not tls\n");
      setTimeout(() => s.destroy(), 1500);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    try {
      const err = await loginError({ RUSTSALE_WA_WS_HOST: "127.0.0.1", RUSTSALE_WA_WS_PORT: String(port) });
      expect(err).toContain("Kết nối bảo mật (TLS) tới WhatsApp thất bại");
      expect(err).toEndWith("(-61)");
      expect(err).not.toContain("�");
    } finally {
      srv.close();
    }
  });
});
