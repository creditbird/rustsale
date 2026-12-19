// RS #465: the linked-device name shown on the phone ("Linked devices") is "RSale", not the old "RustSale".
//   bun test rul-core/wa/tests/wa_device_name_rsale.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockWaEdgeServer, initLegacyDb, pbMap, resolveWaWorkerBin, spawnWaWorker } from "./mock_wa_edge";

let tmp = "";
let bin: string | null = null;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rs465-name-"));
  bin = resolveWaWorkerBin(path.join(tmp, "bin"));
  if (!bin) console.log("[wa_device_name_rsale] no worker binary: skipping");
}, 600_000);
afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

describe("RS #465 WhatsApp linked-device name", () => {
  test("registration ClientPayload announces DeviceProps.os = RSale and nothing says RustSale", async () => {
    if (!bin) return;
    const dir = path.join(tmp, "d");
    initLegacyDb(dir);
    const edge = await MockWaEdgeServer.start({ autoRespondPing: true });
    const worker = spawnWaWorker(bin, dir, edge.workerEnv({}));
    try {
      worker.send({ id: "q", op: "conversationNetwork.startWhatsappQr", args: { attempt_id: "name" } });
      const conn = await edge.waitForConnection(0, 10000);
      const reg = pbMap(pbMap(conn.clientPayload).get(19)!.bytes!);
      const props = pbMap(reg.get(8)!.bytes!);
      expect(props.get(1)!.bytes!.toString()).toBe("RSale");
      expect(conn.clientPayload.includes(Buffer.from("RustSale"))).toBe(false);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 60_000);
});
