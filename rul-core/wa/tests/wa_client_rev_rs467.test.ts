// RS #467: RUSTSALE_WA_CLIENT_REV is honoured only inside the uint32 range; anything else keeps the built-in revision.
//   bun test rul-core/wa/tests/wa_client_rev_rs467.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockWaEdgeServer, initLegacyDb, pbMap, resolveWaWorkerBin, spawnWaWorker } from "./mock_wa_edge";

let tmp = "";
let bin: string | null = null;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rs467-rev-"));
  bin = resolveWaWorkerBin(path.join(tmp, "bin"));
  if (!bin) console.log("[wa_client_rev_rs467] no worker binary: skipping");
}, 600_000);
afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

async function announcedTertiary(rev: string | undefined): Promise<bigint> {
  const dir = path.join(tmp, `d-${Math.random().toString(36).slice(2)}`);
  initLegacyDb(dir);
  const edge = await MockWaEdgeServer.start({ autoRespondPing: true });
  const env = edge.workerEnv({});
  if (rev !== undefined) env.RUSTSALE_WA_CLIENT_REV = rev;
  const worker = spawnWaWorker(bin!, dir, env);
  try {
    worker.send({ id: "q", op: "conversationNetwork.startWhatsappQr", args: { attempt_id: "rev" } });
    const conn = await edge.waitForConnection(0, 10000);
    const ua = pbMap(pbMap(conn.clientPayload).get(5)!.bytes!);
    const ver = pbMap(ua.get(2)!.bytes!);
    return BigInt(ver.get(3)!.val as bigint);
  } finally {
    await worker.close().catch(() => {});
    await edge.close();
  }
}

describe("RS #467 WhatsApp client revision override", () => {
  test("default, valid override, below range, above uint32, garbage", async () => {
    if (!bin) return;
    const def = await announcedTertiary(undefined);
    expect(def).toBeGreaterThanOrEqual(1_000_000_000n);
    expect(await announcedTertiary("1234567890")).toBe(1234567890n);
    expect(await announcedTertiary("999")).toBe(def);
    expect(await announcedTertiary("99999999999")).toBe(def);
    expect(await announcedTertiary("12ab")).toBe(def);
  }, 90_000);
});
