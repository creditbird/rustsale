// RS #385 (M4a): Black-box E2E Protocol / Media / Campaign / Login test suite for `rustsale-wa-worker`
// plus self-contained loopback tests of `mock_wa_edge.ts`.
//
// Run:
//   bun test rul-core/wa/tests/wa_worker_protocol.test.ts
//   RUSTSALE_WA_WORKER_BIN=/path/to/rustsale-wa-worker bun test rul-core/wa/tests/wa_worker_protocol.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildLoginClientPayload,
  buildRegistrationClientPayload,
  decodeWaMessageSummary,
  encodeWaAudioMessage,
  encodeWaDocumentMessage,
  encodeWaExtendedTextMessage,
  encodeWaImageMessage,
  encodeWaReactionMessage,
  encodeWaRevokeMessage,
  encodeWaStickerMessage,
  encodeWaTextMessage,
  encodeWaVideoMessage,
  initLegacyDb,
  mergeNonNullJson,
  MockWaEdgeClient,
  MockWaEdgeServer,
  pbMap,
  renderSpintaxTemplate,
  resolveWaWorkerBin,
  SAMPLE_JPEG_BYTES,
  SAMPLE_PNG_BYTES,
  signPairDeviceResponse,
  spawnWaWorker,
  type WaNode,
  wbDecodePacket,
  wbEncodePacket,
  x25519Pub,
  xedSign,
  xedVerify,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

function makeMediaFixtures() {
  const mkKey = (seed: number) => Buffer.alloc(32, seed);
  const mkHash = (seed: number) => Buffer.alloc(32, seed + 0x20);
  return {
    image: {
      id: "WA-MEDIA-IMG-1",
      proto: encodeWaImageMessage({
        url: "https://mmg.whatsapp.net/o1/v/t62/img-1",
        mimetype: "image/jpeg",
        caption: "Anh san pham B2",
        fileSha256: mkHash(1),
        fileEncSha256: mkHash(2),
        mediaKey: mkKey(1),
        directPath: "/o1/v/t62/img-1",
        fileLength: 4096,
        width: 800,
        height: 600,
        jpegThumbnail: SAMPLE_JPEG_BYTES,
      }),
      mediaKeyB64: mkKey(1).toString("base64"),
      directPath: "/o1/v/t62/img-1",
      fileSha256B64: mkHash(1).toString("base64"),
      fileEncSha256B64: mkHash(2).toString("base64"),
    },
    video: {
      id: "WA-MEDIA-VID-2",
      proto: encodeWaVideoMessage({
        url: "https://mmg.whatsapp.net/o1/v/t62/vid-2",
        mimetype: "video/mp4",
        caption: "Video demo B2",
        fileSha256: mkHash(3),
        fileEncSha256: mkHash(4),
        mediaKey: mkKey(2),
        directPath: "/o1/v/t62/vid-2",
        fileLength: 102400,
        seconds: 12,
        width: 1280,
        height: 720,
        jpegThumbnail: SAMPLE_JPEG_BYTES,
      }),
      mediaKeyB64: mkKey(2).toString("base64"),
      directPath: "/o1/v/t62/vid-2",
    },
    audio: {
      id: "WA-MEDIA-AUD-3",
      proto: encodeWaAudioMessage({
        url: "https://mmg.whatsapp.net/o1/v/t62/aud-3",
        mimetype: "audio/ogg; codecs=opus",
        fileSha256: mkHash(5),
        fileEncSha256: mkHash(6),
        mediaKey: mkKey(3),
        directPath: "/o1/v/t62/aud-3",
        fileLength: 8192,
        seconds: 5,
        ptt: true,
      }),
      mediaKeyB64: mkKey(3).toString("base64"),
      directPath: "/o1/v/t62/aud-3",
    },
    document: {
      id: "WA-MEDIA-DOC-4",
      proto: encodeWaDocumentMessage({
        url: "https://mmg.whatsapp.net/o1/v/t62/doc-4",
        mimetype: "application/pdf",
        title: "BaoGia.pdf",
        fileName: "BaoGia.pdf",
        caption: "Gui anh bao gia",
        fileSha256: mkHash(7),
        fileEncSha256: mkHash(8),
        mediaKey: mkKey(4),
        directPath: "/o1/v/t62/doc-4",
        fileLength: 24576,
        jpegThumbnail: SAMPLE_JPEG_BYTES,
      }),
      mediaKeyB64: mkKey(4).toString("base64"),
      directPath: "/o1/v/t62/doc-4",
    },
    sticker: {
      id: "WA-MEDIA-STK-5",
      proto: encodeWaStickerMessage({
        url: "https://mmg.whatsapp.net/o1/v/t62/stk-5",
        mimetype: "image/webp",
        fileSha256: mkHash(9),
        fileEncSha256: mkHash(10),
        mediaKey: mkKey(5),
        directPath: "/o1/v/t62/stk-5",
        fileLength: 2048,
        width: 512,
        height: 512,
        pngThumbnail: SAMPLE_PNG_BYTES,
      }),
      mediaKeyB64: mkKey(5).toString("base64"),
      directPath: "/o1/v/t62/stk-5",
    },
  };
}

async function pollUntil(
  cond: () => boolean,
  timeoutMs = 10000,
  intervalMs = 50,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}

/** Drives a complete QR pairing flow against a live `rustsale-wa-worker` and `MockWaEdgeServer`. */
async function pairWorkerViaMockEdge(opts: {
  worker: ReturnType<typeof spawnWaWorker>;
  edge: MockWaEdgeServer;
  attemptId: string;
  phoneNumber: string;
  deviceId?: number;
  lidUser?: string;
  bizName?: string;
  refs?: string[];
}) {
  const deviceId = opts.deviceId ?? 12;
  const lidUser = opts.lidUser ?? "9988776655";
  const refs = opts.refs ?? ["REF-EDGE-1", "REF-EDGE-2", "REF-EDGE-3"];
  const acctPriv = crypto.randomBytes(32);

  opts.worker.send({
    id: `qr-${opts.attemptId}`,
    op: "conversationNetwork.startWhatsappQr",
    args: { attempt_id: opts.attemptId },
  });
  const startReply = await opts.worker.waitFor((m) => m.id === `qr-${opts.attemptId}`, 10000);
  expect(startReply.ok).toBeNull();

  const conn0 = await opts.edge.waitForConnection(0, 10000);
  expect(conn0.isRegistration).toBe(true);

  const pairDevIq = conn0.sendPairDevice(refs, `pd-${opts.attemptId}`);
  await conn0.waitPairDeviceAck(pairDevIq, 8000);

  const qr1 = await opts.worker.waitFor(
    (m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === opts.attemptId,
    10000,
  );
  const qrParts = String(qr1.data.qrRaw).split(",");
  expect(qrParts.length).toBe(4);
  const idPub = Buffer.from(qrParts[2]!, "base64");
  const advSecret = Buffer.from(qrParts[3]!, "base64");
  expect(idPub.length).toBe(32);
  expect(advSecret.length).toBe(32);

  const ps = conn0.sendPairSuccess({
    jid: `${opts.phoneNumber}:${deviceId}@s.whatsapp.net`,
    lid: `${lidUser}:${deviceId}@lid`,
    idPub,
    advSecret,
    acctPriv,
    keyIndex: 5,
    bizName: opts.bizName ?? "RustSale Shop",
    platform: "android",
  });
  await conn0.waitPairDeviceSign(
    {
      verifyIdPub: idPub,
      verifyInnerDetails: ps.innerDetails,
      verifyAcctPub: ps.acctPub,
      isHosted: false,
    },
    10000,
  );
  conn0.sendStreamError(515);

  const conn1 = await opts.edge.waitForConnection(1, 10000);
  expect(conn1.isRegistration).toBe(false);

  const loginOk = await opts.worker.waitFor(
    (m) => m.event === "whatsapp-login-success" && m.data?.attemptId === opts.attemptId,
    10000,
  );

  return { qr1, loginOk, conn0, conn1 };
}

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-wa-proto-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) {
    console.log(
      "[wa_worker_protocol] RUSTSALE_WA_WORKER_BIN not set and scripts/v4/build-rul-wa-worker.sh absent: " +
        "running full mock_wa_edge loopback self-tests and cleanly skipping binary-dependent E2E cases.",
    );
  } else {
    console.log(`[wa_worker_protocol] Using rustsale-wa-worker binary: ${waWorkerBin}`);
  }
});

afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) {
    fs.rmSync(suiteTmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite 1: `mock_wa_edge.ts` Self-Contained Loopback & Protocol Parity Tests
// (Always runs — zero external binary dependency)
// ============================================================================

describe("mock_wa_edge: self-contained loopback TLS WSS + Noise_XX + WABinary v3 + waproto", () => {
  test("1. WABinary v3 encode/decode roundtrip (raw & zlib-compressed, AD_JID, binary, double-byte tokens)", () => {
    const complex: WaNode = {
      tag: "iq",
      attrs: {
        id: "3EB0A1B2C3D4",
        type: "set",
        from: "84901234567:12@s.whatsapp.net",
        to: "120363025246125486@g.us",
        xmlns: "w:gp2",
      },
      content: [
        {
          tag: "pair-device",
          attrs: { mode: "read-self" },
          content: [
            { tag: "ref", attrs: {}, content: Buffer.from("REF-01-BIN", "utf8") },
            { tag: "body", attrs: {}, content: "Xin chào RustSale v4" },
          ],
        },
      ],
    };

    for (const compress of [false, true]) {
      const wire = wbEncodePacket(complex, compress);
      expect(wire[0]).toBe(compress ? 0x02 : 0x00);
      const decoded = wbDecodePacket(wire);
      expect(decoded.tag).toBe("iq");
      expect(decoded.attrs.id).toBe("3EB0A1B2C3D4");
      expect(decoded.attrs.from).toBe("84901234567:12@s.whatsapp.net");
      expect(decoded.attrs.to).toBe("120363025246125486@g.us");
      expect(decoded.attrs.xmlns).toBe("w:gp2");
      const pd = (decoded.content as WaNode[])[0]!;
      expect(pd.tag).toBe("pair-device");
      expect(pd.attrs.mode).toBe("read-self");
      const kids = pd.content as WaNode[];
      expect((kids[0]!.content as Buffer).toString("utf8")).toBe("REF-01-BIN");
      expect((kids[1]!.content as Buffer).toString("utf8")).toBe("Xin chào RustSale v4");
    }
  });

  test("2. Full loopback QR pair (pair-device -> pair-success -> pair-device-sign -> 515 -> Login) + strict TLS/Noise", async () => {
    const idPriv = crypto.randomBytes(32);
    const idPub = x25519Pub(idPriv);
    const skeyPub = x25519Pub(crypto.randomBytes(32));
    const skeySig = xedSign(idPriv, Buffer.concat([Buffer.from([0x05]), skeyPub]));
    const advSecret = crypto.randomBytes(32);
    const acctPriv = crypto.randomBytes(32);
    const noisePriv = crypto.randomBytes(32);

    let verifiedSign = false;
    let sawLoginReconnect = false;

    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      onConn: async (conn) => {
        expect(conn.upgradeReq).toContain("GET /ws/chat HTTP/1.1");
        expect(conn.upgradeReq).toContain("Origin: https://web.whatsapp.com");
        if (conn.index === 0) {
          expect(conn.isRegistration).toBe(true);
          const iqId = conn.sendPairDevice(["REF-A", "REF-B", "REF-C"]);
          await conn.waitPairDeviceAck(iqId);

          const ps = conn.sendPairSuccess({
            jid: "84901234567:12@s.whatsapp.net",
            lid: "9988776655:12@lid",
            idPub,
            advSecret,
            acctPriv,
            keyIndex: 7,
          });
          const sign = await conn.waitPairDeviceSign({
            verifyIdPub: idPub,
            verifyInnerDetails: ps.innerDetails,
            verifyAcctPub: ps.acctPub,
          });
          expect(sign.keyIndex).toBe("7");
          verifiedSign = true;
          conn.sendStreamError(515);
        } else if (conn.index === 1) {
          expect(conn.isRegistration).toBe(false);
          const cp = pbMap(conn.clientPayload);
          expect(cp.get(1)?.val).toBe(84901234567n);
          expect(cp.get(18)?.val).toBe(12n);
          expect(cp.get(33)?.val).toBe(1n);
          sawLoginReconnect = true;
        }
      },
    });

    try {
      // Negative: strict TLS rejects self-signed cert when caCertPath is omitted
      await expect(
        MockWaEdgeClient.connect({
          host: edge.host,
          port: edge.port,
          noiseRootPub: edge.noiseRootPub,
          nowSec: edge.nowSec,
          clientStaticPriv: noisePriv,
          clientPayload: buildLoginClientPayload({ username: 84901234567n, device: 12 }),
        }),
      ).rejects.toThrow();

      // Connection 0: Registration + QR Pair
      const regPayload = buildRegistrationClientPayload({
        regId: 424242,
        skeyId: 7,
        idPub,
        skeyPub,
        skeySig,
      });
      const c0 = await MockWaEdgeClient.connect({
        host: edge.host,
        port: edge.port,
        caCertPath: edge.certPath,
        noiseRootPub: edge.noiseRootPub,
        nowSec: edge.nowSec,
        clientStaticPriv: noisePriv,
        clientPayload: regPayload,
      });

      const pd = await c0.nextNode();
      expect(pd.tag).toBe("iq");
      const refs = ((pd.content as WaNode[])[0]!.content as WaNode[]).map((n) =>
        (n.content as Buffer).toString("utf8"),
      );
      expect(refs).toEqual(["REF-A", "REF-B", "REF-C"]);
      c0.sendNode({ tag: "iq", attrs: { id: pd.attrs.id!, type: "result", to: "s.whatsapp.net" } });

      const psNode = await c0.nextNode();
      const psChild = (psNode.content as WaNode[])[0]!;
      const diNode = (psChild.content as WaNode[]).find((n) => n.tag === "device-identity")!;
      const signed = signPairDeviceResponse({
        hmacContainer: diNode.content as Buffer,
        idPriv,
        advSecret,
      });
      c0.sendNode({
        tag: "iq",
        attrs: { id: psNode.attrs.id!, type: "result", to: "s.whatsapp.net" },
        content: [
          {
            tag: "pair-device-sign",
            attrs: {},
            content: [
              {
                tag: "device-identity",
                attrs: { "key-index": String(signed.keyIndex) },
                content: signed.responseBytes,
              },
            ],
          },
        ],
      });

      const err515 = await c0.nextNode();
      expect(err515.tag).toBe("stream:error");
      expect(err515.attrs.code).toBe("515");
      c0.close();

      // Connection 1: Login reconnect + auto-ping
      const c1 = await MockWaEdgeClient.connect({
        host: edge.host,
        port: edge.port,
        caCertPath: edge.certPath,
        noiseRootPub: edge.noiseRootPub,
        nowSec: edge.nowSec,
        clientStaticPriv: noisePriv,
        clientPayload: buildLoginClientPayload({ username: 84901234567n, device: 12 }),
      });
      c1.sendNode({
        tag: "iq",
        attrs: { id: "ping-1", type: "get", xmlns: "w:p", to: "s.whatsapp.net" },
        content: [{ tag: "ping", attrs: {} }],
      });
      const pongIq = await c1.nextNode();
      expect(pongIq.tag).toBe("iq");
      expect(pongIq.attrs.id).toBe("ping-1");
      expect(pongIq.attrs.type).toBe("result");
      c1.close();

      await edge.waitHandlers();
      expect(edge.errors).toEqual([]);
      expect(verifiedSign).toBe(true);
      expect(sawLoginReconnect).toBe(true);
    } finally {
      await edge.close();
    }
  });

  test("3. Loopback fail-closed Noise cert forgery, B5 pair error, B2 5 media types, outbound CDN+ack/receipt & logged_out 401", async () => {
    // 3a. Tampered Noise CertChain rejected fail-closed
    const badEdge = await MockWaEdgeServer.start({ tamperCert: true });
    try {
      await expect(
        MockWaEdgeClient.connect({
          host: badEdge.host,
          port: badEdge.port,
          caCertPath: badEdge.certPath,
          noiseRootPub: badEdge.noiseRootPub,
          nowSec: badEdge.nowSec,
          clientStaticPriv: crypto.randomBytes(32),
          clientPayload: buildLoginClientPayload({ username: 84901234567n, device: 1 }),
        }),
      ).rejects.toThrow(/WA_ERR_CERT/);
    } finally {
      await badEdge.close();
    }

    // 3b. B5 pair error + B2 inbound 5 media types + group message + outbound CDN/ack/receipt + 401 logged_out
    const fixtures = makeMediaFixtures();
    const edge = await MockWaEdgeServer.start({
      autoRespondMediaConn: true,
      autoAckOutbound: true,
      autoDeliveryReceiptOutbound: true,
      onConn: async (conn) => {
        if (conn.index === 0) {
          // B5: reject pairing with 408 pair-timeout
          conn.sendPairError("pair-err-1", 408, "pair-timeout");
          return;
        }
        // Push all 5 B2 media types + 1 group text message with mention & quote
        conn.sendInboundMessage({
          id: fixtures.image.id,
          from: "84909998888@s.whatsapp.net",
          notify: "Khach B2",
          type: "media",
          protoBytes: fixtures.image.proto,
        });
        conn.sendInboundMessage({
          id: fixtures.video.id,
          from: "84909998888@s.whatsapp.net",
          type: "media",
          protoBytes: fixtures.video.proto,
        });
        conn.sendInboundMessage({
          id: fixtures.audio.id,
          from: "84909998888@s.whatsapp.net",
          type: "media",
          protoBytes: fixtures.audio.proto,
        });
        conn.sendInboundMessage({
          id: fixtures.document.id,
          from: "84909998888@s.whatsapp.net",
          type: "media",
          protoBytes: fixtures.document.proto,
        });
        conn.sendInboundMessage({
          id: fixtures.sticker.id,
          from: "84909998888@s.whatsapp.net",
          type: "media",
          protoBytes: fixtures.sticker.proto,
        });
        conn.sendInboundMessage({
          id: "WA-GRP-MSG-6",
          from: "120363025246125486@g.us",
          participant: "84907776666@s.whatsapp.net",
          notify: "Nguyen Group",
          type: "text",
          protoBytes: encodeWaExtendedTextMessage("Chao @84901234567 trong nhom", {
            stanzaId: fixtures.image.id,
            participant: "84909998888@s.whatsapp.net",
            quotedText: "Anh san pham B2",
            mentionedJids: ["84901234567@s.whatsapp.net"],
          }),
        });
      },
    });

    try {
      // Conn 0: B5 pair error
      const c0 = await MockWaEdgeClient.connect({
        host: edge.host,
        port: edge.port,
        caCertPath: edge.certPath,
        noiseRootPub: edge.noiseRootPub,
        nowSec: edge.nowSec,
        clientStaticPriv: crypto.randomBytes(32),
        clientPayload: buildLoginClientPayload({ username: 84901234567n, device: 1 }),
      });
      const pairErr = await c0.nextNode();
      expect(pairErr.tag).toBe("iq");
      expect(pairErr.attrs.type).toBe("error");
      expect((pairErr.content as WaNode[])[0]!.attrs.code).toBe("408");
      c0.close();

      // Conn 1: Inbound 5 media + group + outbound media upload + ack/receipt + logged_out
      const c1 = await MockWaEdgeClient.connect({
        host: edge.host,
        port: edge.port,
        caCertPath: edge.certPath,
        noiseRootPub: edge.noiseRootPub,
        nowSec: edge.nowSec,
        clientStaticPriv: crypto.randomBytes(32),
        clientPayload: buildLoginClientPayload({ username: 84901234567n, device: 1 }),
      });

      const receivedSummaries = [];
      for (let i = 0; i < 6; i++) {
        const stanza = await c1.nextNode();
        expect(stanza.tag).toBe("message");
        const enc = (stanza.content as WaNode[]).find((n) => n.tag === "enc")!;
        const summary = decodeWaMessageSummary(enc.content as Buffer);
        receivedSummaries.push({ id: stanza.attrs.id, from: stanza.attrs.from, participant: stanza.attrs.participant, summary });
      }

      expect(receivedSummaries.map((r) => r.summary.kind)).toEqual([
        "image",
        "video",
        "audio",
        "file",
        "sticker",
        "text",
      ]);
      expect(receivedSummaries[0]!.summary.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(receivedSummaries[1]!.summary.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(receivedSummaries[2]!.summary.thumbnailDataUrl).toBeUndefined();
      expect(receivedSummaries[3]!.summary.fileName).toBe("BaoGia.pdf");
      expect(receivedSummaries[3]!.summary.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(receivedSummaries[4]!.summary.thumbnailDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
      expect(receivedSummaries[5]!.from).toBe("120363025246125486@g.us");
      expect(receivedSummaries[5]!.participant).toBe("84907776666@s.whatsapp.net");
      expect(receivedSummaries[5]!.summary.mentionedJids).toEqual(["84901234567@s.whatsapp.net"]);
      expect(receivedSummaries[5]!.summary.quoteStanzaId).toBe(fixtures.image.id);

      // Verify media_conn IQ + local mock CDN upload + outbound message auto-ack/receipt
      c1.sendNode({
        tag: "iq",
        attrs: { id: "mc-1", type: "set", xmlns: "w:m", to: "s.whatsapp.net" },
        content: [{ tag: "media_conn", attrs: {} }],
      });
      const mcRes = await c1.nextNode();
      const mcNode = (mcRes.content as WaNode[])[0]!;
      expect(mcNode.tag).toBe("media_conn");
      const cdnHost = (mcNode.content as WaNode[])[0]!.attrs.hostname!;
      const upResp = await fetch(`http://${cdnHost}/mms/image`, {
        method: "POST",
        body: SAMPLE_JPEG_BYTES,
      });
      expect(upResp.status).toBe(200);
      const upJson = (await upResp.json()) as { url: string; direct_path: string };
      expect(upJson.direct_path.startsWith("/mms/mock/")).toBe(true);
      expect(edge.cdnUploads.length).toBe(1);

      c1.sendNode({
        tag: "message",
        attrs: { id: "OUT-MSG-1", to: "84909998888@s.whatsapp.net", type: "text" },
        content: [{ tag: "enc", attrs: { v: "2", type: "msg" }, content: encodeWaTextMessage("Outbox OK") }],
      });
      const outRec = await edge.waitForOutboundMessage(1);
      expect(outRec.node.attrs.id).toBe("OUT-MSG-1");
      const ack = await c1.nextNode();
      expect(ack.tag).toBe("ack");
      expect(ack.attrs.id).toBe("OUT-MSG-1");
      expect(ack.attrs.class).toBe("message");
      const rcpt = await c1.nextNode();
      expect(rcpt.tag).toBe("receipt");
      expect(rcpt.attrs.id).toBe("OUT-MSG-1");
      expect(rcpt.attrs.type).toBe("delivery");

      // Logged out 401 from phone
      edge.connections[1]!.sendLoggedOut("device_removed");
      const lo = await c1.nextNode();
      expect(lo.tag).toBe("stream:error");
      expect(lo.attrs.code).toBe("401");
      await c1.waitClose();

      await edge.waitHandlers();
      expect(edge.errors).toEqual([]);
    } finally {
      await edge.close();
    }
  });

  test("4. Parity helpers: mergeNonNullJson (anti-history-sync null wipe), nested spintax, legacy_schema.sql boot", () => {
    // merge_non_null_json MUST keep media_key/direct_path when patch has nulls
    const liveMeta = {
      media_type: "image",
      mime_type: "image/jpeg",
      direct_path: "/o1/v/t62/live",
      media_key: "bGl2ZS1rZXk=",
      file_sha256: "c2hhMQ==",
      file_enc_sha256: "ZW5jMQ==",
      width: 800,
    };
    const historyPatch = {
      media_type: "image",
      direct_path: null,
      media_key: null,
      file_sha256: null,
      height: 600,
    };
    const merged = mergeNonNullJson(liveMeta, historyPatch) as Record<string, unknown>;
    expect(merged.media_key).toBe("bGl2ZS1rZXk=");
    expect(merged.direct_path).toBe("/o1/v/t62/live");
    expect(merged.file_sha256).toBe("c2hhMQ==");
    expect(merged.width).toBe(800);
    expect(merged.height).toBe(600);

    // Nested spintax + case-insensitive [var] + unbalanced closing brace safety
    const r0 = renderSpintaxTemplate(
      "{Chao {anh|chi}|Xin chao} [NAME] } [unknown]",
      { name: "Minh" },
      () => 0,
    );
    expect(r0).toBe("Chao anh Minh } [unknown]");
    const r1 = renderSpintaxTemplate(
      "{Chao {anh|chi}|Xin chao} [Name]",
      { name: "Lan" },
      () => 1,
    );
    expect(r1).toBe("Xin chao Lan");

    // Reaction & revoke waproto sanity
    expect(
      decodeWaMessageSummary(
        encodeWaReactionMessage({
          remoteJid: "84909998888@s.whatsapp.net",
          fromMe: false,
          targetId: "M1",
          emoji: "👍",
        }),
      ).kind,
    ).toBe("reaction");
    expect(
      decodeWaMessageSummary(
        encodeWaRevokeMessage({
          remoteJid: "84909998888@s.whatsapp.net",
          fromMe: false,
          targetId: "M1",
        }),
      ).kind,
    ).toBe("revoke");

    // legacy_schema.sql initializes cleanly with 0600 perms & WAL mode
    const dbDir = path.join(suiteTmpDir, "self-schema-check");
    const dbPath = initLegacyDb(dbDir);
    expect(fs.statSync(dbDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    const db = new Database(dbPath, { readonly: true });
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r: any) => r.name);
    db.close();
    for (const required of [
      "channel_accounts",
      "whatsapp_sessions",
      "whatsapp_lid_pn_mappings",
      "whatsapp_outreach_campaigns",
      "whatsapp_campaign_recipients",
      "contact_suppression_list",
      "channel_conversations",
      "messages",
      "message_attachments",
      "message_outbox_jobs",
      "conversation_deltas",
    ]) {
      expect(tables).toContain(required);
    }
  });
});

// ============================================================================
// Suite 2: `rustsale-wa-worker` Black-Box E2E Protocol / Media / Campaign / Login
// (Runs automatically when RUSTSALE_WA_WORKER_BIN is set or build script exists)
// ============================================================================

function skipIfNoWorker(caseName: string): boolean {
  if (!waWorkerBin) {
    console.log(`[wa_worker_protocol] SKIP (${caseName}): RUSTSALE_WA_WORKER_BIN not available yet`);
    return true;
  }
  return false;
}

describe("rustsale-wa-worker: black-box E2E over mock_wa_edge", () => {
  test("E2E-1: QR pairing (whatsapp-qr-code sequence++ -> whatsapp-login-success -> DB + session_<key>.db v2 0600)", async () => {
    if (skipIfNoWorker("E2E-1 QR pairing")) return;

    const dataDir = path.join(suiteTmpDir, "e2e1-qr-pair");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({ autoRespondPing: true });
    const worker = spawnWaWorker(
      waWorkerBin!,
      dataDir,
      edge.workerEnv({ RUSTSALE_WA_QR_ROTATE_MS: "250" }),
    );

    try {
      const attemptId = "att-e2e1-qr";
      const phone = "84901234567";
      const acctPriv = crypto.randomBytes(32);

      worker.send({
        id: 1,
        op: "conversationNetwork.startWhatsappQr",
        args: { attempt_id: attemptId },
      });
      expect(await worker.waitFor((m) => m.id === 1)).toEqual({ id: 1, ok: null });

      const conn0 = await edge.waitForConnection(0, 10000);
      expect(conn0.isRegistration).toBe(true);

      // Push 3 rotating QR refs -> expect sequence strictly increasing
      const pdIq = conn0.sendPairDevice(["REF-E2E-1", "REF-E2E-2", "REF-E2E-3"]);
      await conn0.waitPairDeviceAck(pdIq, 8000);

      const evQr1 = await worker.waitFor(
        (m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId,
        10000,
      );
      expect(evQr1.data.sequence).toBe(1);
      expect(evQr1.data.expiresInSec).toBeGreaterThan(0);
      expect(String(evQr1.data.qrRaw).startsWith("REF-E2E-1,")).toBe(true);

      // Wait briefly for timer-driven QR rotation; if worker uses fixed 60s timer, push fresh pair-device
      let evQr2: any = null;
      try {
        evQr2 = await worker.waitFor(
          (m) =>
            m.event === "whatsapp-qr-code" &&
            m.data?.attemptId === attemptId &&
            Number(m.data?.sequence) > Number(evQr1.data.sequence),
          800,
        );
      } catch {
        const pdIq2 = conn0.sendPairDevice(["REF-E2E-ROT-2"], "pd-rot-2");
        await conn0.waitPairDeviceAck(pdIq2, 8000);
        evQr2 = await worker.waitFor(
          (m) =>
            m.event === "whatsapp-qr-code" &&
            m.data?.attemptId === attemptId &&
            Number(m.data?.sequence) > Number(evQr1.data.sequence),
          10000,
        );
      }
      expect(evQr2.data.sequence).toBeGreaterThan(evQr1.data.sequence);

      // Extract worker's idPub + advSecret from qrRaw (acting as real phone scanner)
      const parts = String(evQr2.data.qrRaw).split(",");
      expect(parts.length).toBe(4);
      const idPub = Buffer.from(parts[2]!, "base64");
      const advSecret = Buffer.from(parts[3]!, "base64");

      const ps = conn0.sendPairSuccess({
        jid: `${phone}:12@s.whatsapp.net`,
        lid: "9988776655:12@lid",
        idPub,
        advSecret,
        acctPriv,
        keyIndex: 5,
        bizName: "Agency QA",
        platform: "android",
      });
      await conn0.waitPairDeviceSign({
        verifyIdPub: idPub,
        verifyInnerDetails: ps.innerDetails,
        verifyAcctPub: ps.acctPub,
      });
      conn0.sendStreamError(515);

      const conn1 = await edge.waitForConnection(1, 10000);
      expect(conn1.isRegistration).toBe(false);

      const evOk = await worker.waitFor(
        (m) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId,
        10000,
      );
      expect(evOk.data.accountKey).toBe(`wa_${phone}`);
      expect(evOk.data.phoneNumber).toBe(phone);
      expect(evOk.data.accountId).toBeGreaterThan(0);

      // Verify SQLite CRM tables
      const db = new Database(dbPath, { readonly: true });
      const acc = db
        .query("SELECT id, channel, provider_account_key, enabled, connection_status FROM channel_accounts WHERE provider_account_key = ?")
        .get(`wa_${phone}`) as any;
      expect(acc).toBeTruthy();
      expect(acc.channel).toBe("whatsapp");
      expect(acc.enabled).toBe(1);
      expect(acc.connection_status).toBe("connected");

      const sess = db
        .query("SELECT channel_account_id, account_key, phone_number, session_db_filename, is_valid FROM whatsapp_sessions WHERE channel_account_id = ?")
        .get(acc.id) as any;
      db.close();
      expect(sess).toBeTruthy();
      expect(sess.account_key).toBe(`wa_${phone}`);
      expect(sess.phone_number).toBe(phone);
      expect(sess.session_db_filename).toBe(`session_wa_${phone}.db`);
      expect(sess.is_valid).toBe(1);

      // Verify permanent session_<key>.db has PRAGMA user_version = 2 and mode 0600 in 0700 dir
      const sessionsDir = path.join(dataDir, "whatsapp-sessions");
      const sessDbPath = path.join(sessionsDir, `session_wa_${phone}.db`);
      expect(fs.statSync(sessionsDir).mode & 0o777).toBe(0o700);
      expect(fs.existsSync(sessDbPath)).toBe(true);
      expect(fs.statSync(sessDbPath).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(path.join(sessionsDir, `temp_${attemptId}.db`))).toBe(false);

      const sdb = new Database(sessDbPath, { readonly: true });
      const uv = sdb.query("PRAGMA user_version").get() as { user_version: number };
      sdb.close();
      expect(uv.user_version).toBe(2);
    } finally {
      expect(await worker.close()).toBe(0);
      await edge.close();
    }
  });

  test("E2E-2 (B5): Pair rejection / timeout emits whatsapp-login-error {attemptId, error} and cleans temp DB", async () => {
    if (skipIfNoWorker("E2E-2 B5 login error")) return;

    const dataDir = path.join(suiteTmpDir, "e2e2-b5-err");
    initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      onConn: async (conn) => {
        const iqId = conn.sendPairDevice(["REF-FAIL-1"]);
        try {
          await conn.waitPairDeviceAck(iqId, 4000);
        } catch {}
        // Simulate server rejection / timeout during pairing
        conn.sendPairError(iqId, 408, "pair-timeout");
        conn.sendStreamError(408);
        conn.closeWs(1008);
      },
    });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());

    try {
      const attemptId = "att-b5-timeout";
      worker.send({
        id: 2,
        op: "conversationNetwork.startWhatsappQr",
        args: { attempt_id: attemptId },
      });
      expect(await worker.waitFor((m) => m.id === 2)).toEqual({ id: 2, ok: null });

      const evErr = await worker.waitFor(
        (m) => m.event === "whatsapp-login-error" && m.data?.attemptId === attemptId,
        12000,
      );
      expect(evErr.data.attemptId).toBe(attemptId);
      expect(typeof evErr.data.error).toBe("string");
      expect(evErr.data.error.trim().length).toBeGreaterThan(0);

      const tempDb = path.join(dataDir, "whatsapp-sessions", `temp_${attemptId}.db`);
      await pollUntil(() => !fs.existsSync(tempDb), 5000, 50, "temp DB cleanup");
    } finally {
      expect(await worker.close()).toBe(0);
      await edge.close();
    }
  });

  test("E2E-3 (B2): Inbound 5 media types (merge_non_null_json + thumbnail data-URL) & Outbound text + attachments-spool media", async () => {
    if (skipIfNoWorker("E2E-3 B2 media & outbox")) return;

    const dataDir = path.join(suiteTmpDir, "e2e3-b2-media");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondMediaConn: true,
      autoAckOutbound: true,
      autoDeliveryReceiptOutbound: true,
    });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());

    try {
      const { loginOk, conn1 } = await pairWorkerViaMockEdge({
        worker,
        edge,
        attemptId: "att-e2e3",
        phoneNumber: "84901234568",
      });
      const accountId = Number(loginOk.data.accountId);
      const fixtures = makeMediaFixtures();
      const peerJid = "84909991111@s.whatsapp.net";

      // 1. Push all 5 B2 inbound media messages + 1 group message
      conn1.sendInboundMessage({ id: fixtures.image.id, from: peerJid, notify: "Khach Media", type: "media", protoBytes: fixtures.image.proto });
      conn1.sendInboundMessage({ id: fixtures.video.id, from: peerJid, type: "media", protoBytes: fixtures.video.proto });
      conn1.sendInboundMessage({ id: fixtures.audio.id, from: peerJid, type: "media", protoBytes: fixtures.audio.proto });
      conn1.sendInboundMessage({ id: fixtures.document.id, from: peerJid, type: "media", protoBytes: fixtures.document.proto });
      conn1.sendInboundMessage({ id: fixtures.sticker.id, from: peerJid, type: "media", protoBytes: fixtures.sticker.proto });
      conn1.sendInboundMessage({
        id: "WA-E2E3-GRP-1",
        from: "120363025246125486@g.us",
        participant: "84907778888@s.whatsapp.net",
        notify: "Group Member",
        type: "text",
        protoBytes: encodeWaTextMessage("Hello group E2E3"),
      });

      const checkDb = new Database(dbPath, { readonly: true });
      try {
        await pollUntil(
          () => {
            const c = checkDb
              .query("SELECT COUNT(*) as c FROM message_attachments")
              .get() as { c: number };
            return c.c >= 5;
          },
          10000,
          100,
          "5 inbound media attachments persisted",
        );

        const rows = checkDb
          .query(
            `SELECT m.provider_message_id, a.attachment_type, a.file_name, a.thumbnail_url, a.metadata_json
             FROM messages m
             JOIN message_attachments a ON a.message_id = m.id
             ORDER BY a.id ASC`,
          )
          .all() as any[];
        expect(rows.length).toBe(5);
        expect(rows.map((r) => r.attachment_type).sort()).toEqual([
          "audio",
          "file",
          "image",
          "sticker",
          "video",
        ]);

        const imgRow = rows.find((r) => r.provider_message_id === fixtures.image.id);
        expect(imgRow.thumbnail_url?.startsWith("data:image/jpeg;base64,")).toBe(true);
        const imgMeta = JSON.parse(imgRow.metadata_json);
        expect(imgMeta.media_key).toBe(fixtures.image.mediaKeyB64);
        expect(imgMeta.direct_path).toBe(fixtures.image.directPath);
        expect(imgMeta.file_sha256).toBe(fixtures.image.fileSha256B64);
        expect(imgMeta.file_enc_sha256).toBe(fixtures.image.fileEncSha256B64);

        const stkRow = rows.find((r) => r.provider_message_id === fixtures.sticker.id);
        expect(stkRow.thumbnail_url?.startsWith("data:image/png;base64,")).toBe(true);

        // 2. Replay same image provider_message_id WITHOUT media_key/direct_path (simulating History Sync)
        //    Verify merge_non_null_json preserves existing media_key & direct_path!
        conn1.sendInboundMessage({
          id: fixtures.image.id,
          from: peerJid,
          type: "media",
          protoBytes: encodeWaImageMessage({
            url: "https://mmg.whatsapp.net/o1/v/t62/img-1-refreshed",
            mimetype: "image/jpeg",
            caption: "Anh san pham B2",
            height: 600,
          }),
        });
        await new Promise((r) => setTimeout(r, 400));

        const imgRowsAfter = checkDb
          .query(
            `SELECT a.metadata_json, a.remote_url
             FROM messages m JOIN message_attachments a ON a.message_id = m.id
             WHERE m.provider_message_id = ?`,
          )
          .all(fixtures.image.id) as any[];
        expect(imgRowsAfter.length).toBe(1); // No duplicate row
        const mergedMeta = JSON.parse(imgRowsAfter[0]!.metadata_json);
        expect(mergedMeta.media_key).toBe(fixtures.image.mediaKeyB64);
        expect(mergedMeta.direct_path).toBe(fixtures.image.directPath);
      } finally {
        checkDb.close();
      }

      // 3. Outbound text + spool media via message_outbox_jobs
      const spoolDir = path.join(dataDir, "attachments-spool");
      fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
      const spoolImgPath = path.join(spoolDir, "e2e3-outbound.jpg");
      fs.writeFileSync(spoolImgPath, SAMPLE_JPEG_BYTES, { mode: 0o600 });

      const wdb = new Database(dbPath);
      const now = new Date().toISOString();
      const conv = wdb
        .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
        .get(accountId, peerJid) as { id: number };
      expect(conv).toBeTruthy();

      // Outbound text job
      const textMsgId = Number(
        wdb
          .query(
            `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status)
             VALUES (?, 'outbound', 'text', 'Xin chao outbound text', '{}', ?, 'queued')`,
          )
          .run(conv.id, now).lastInsertRowid,
      );
      wdb
        .query(
          `INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at)
           VALUES ('job-text-1', ?, ?, 'pending', 0, ?, ?)`,
        )
        .run(textMsgId, accountId, now, now);

      // Outbound media job reading from attachments-spool/
      const mediaMsgId = Number(
        wdb
          .query(
            `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status)
             VALUES (?, 'outbound', 'image', 'Caption anh outbound', ?, ?, 'queued')`,
          )
          .run(conv.id, JSON.stringify({ local_path: spoolImgPath, caption: "Caption anh outbound" }), now)
          .lastInsertRowid,
      );
      wdb
        .query(
          `INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, local_path, metadata_json, created_at)
           VALUES (?, 'image', 'e2e3-outbound.jpg', 'image/jpeg', ?, '{}', ?)`,
        )
        .run(mediaMsgId, spoolImgPath, now);
      wdb
        .query(
          `INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at)
           VALUES ('job-media-2', ?, ?, 'pending', 0, ?, ?)`,
        )
        .run(mediaMsgId, accountId, now, now);
      wdb.close();

      await edge.waitForOutboundMessage(2, 12000);
      const rdb = new Database(dbPath, { readonly: true });
      try {
        await pollUntil(
          () => {
            const doneJobs = rdb
              .query("SELECT COUNT(*) as c FROM message_outbox_jobs WHERE status = 'completed'")
              .get() as { c: number };
            return doneJobs.c === 2;
          },
          10000,
          100,
          "2 outbox jobs completed",
        );
        const statuses = rdb
          .query("SELECT id, status FROM messages WHERE id IN (?, ?) ORDER BY id")
          .all(textMsgId, mediaMsgId) as Array<{ id: number; status: string }>;
        for (const st of statuses) {
          expect(["sent", "delivered", "read"]).toContain(st.status);
        }
      } finally {
        rdb.close();
      }
    } finally {
      expect(await worker.close()).toBe(0);
      await edge.close();
    }
  });

  test("E2E-4 (B4): Campaign outreach with spintax emits STRICTLY 0 conversation-message-delta events", async () => {
    if (skipIfNoWorker("E2E-4 B4 campaign zero delta")) return;

    const dataDir = path.join(suiteTmpDir, "e2e4-b4-campaign");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoAckOutbound: true,
    });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());

    try {
      const { loginOk } = await pairWorkerViaMockEdge({
        worker,
        edge,
        attemptId: "att-e2e4",
        phoneNumber: "84901234569",
      });
      const accountId = Number(loginOk.data.accountId);

      // Seed campaign + 2 recipients (quiet hours disabled, 0 delay for fast test)
      const wdb = new Database(dbPath);
      const now = new Date().toISOString();
      const campaignId = Number(
        wdb
          .query(
            `INSERT INTO whatsapp_outreach_campaigns (
               name, status, total_recipients, assigned_account_ids_json,
               rate_limit_min_delay_secs, rate_limit_max_delay_secs,
               burst_limit_per_batch, burst_pause_secs,
               quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone,
               created_at, updated_at
             ) VALUES ('B4 Zero Delta Campaign', 'draft', 2, ?, 0, 0, 10, 0, 0, '22:00', '07:30', 'Asia/Ho_Chi_Minh', ?, ?)`,
          )
          .run(JSON.stringify([accountId]), now, now).lastInsertRowid,
      );

      const rendered1 = renderSpintaxTemplate("{Xin chao|Chao ban} {anh|chi} Khach 1", {}, () => 0);
      const rendered2 = renderSpintaxTemplate("{Xin chao|Chao ban} {anh|chi} Khach 2", {}, () => 1);
      wdb
        .query(
          `INSERT INTO whatsapp_campaign_recipients (
             campaign_id, recipient_phone_raw, recipient_phone_e164, recipient_jid,
             status, rendered_text, created_at, updated_at
           ) VALUES (?, '0908881111', '84908881111', '84908881111@s.whatsapp.net', 'pending', ?, ?, ?)`,
        )
        .run(campaignId, rendered1, now, now);
      wdb
        .query(
          `INSERT INTO whatsapp_campaign_recipients (
             campaign_id, recipient_phone_raw, recipient_phone_e164, recipient_jid,
             status, rendered_text, created_at, updated_at
           ) VALUES (?, '0908882222', '84908882222', '84908882222@s.whatsapp.net', 'pending', ?, ?, ?)`,
        )
        .run(campaignId, rendered2, now, now);
      wdb.close();

      const deltaCountBefore = worker.eventsByName("conversation-message-delta").length;

      worker.send({
        id: 40,
        op: "campaigns.startWhatsappCampaign",
        args: { campaign_id: campaignId },
      });
      expect(await worker.waitFor((m) => m.id === 40)).toEqual({ id: 40, ok: null });

      await edge.waitForOutboundMessage(2, 15000);

      const rdb = new Database(dbPath, { readonly: true });
      try {
        await pollUntil(
          () => {
            const c = rdb
              .query("SELECT status, sent_count FROM whatsapp_outreach_campaigns WHERE id = ?")
              .get(campaignId) as { status: string; sent_count: number };
            return c.status === "completed" && c.sent_count === 2;
          },
          12000,
          100,
          "campaign completed with sent_count=2",
        );
      } finally {
        rdb.close();
      }

      // Allow any stray async stdout event to flush before asserting B4
      await new Promise((r) => setTimeout(r, 300));
      const deltasAfter = worker.eventsByName("conversation-message-delta");
      expect(deltasAfter.length - deltaCountBefore).toBe(0);
    } finally {
      expect(await worker.close()).toBe(0);
      await edge.close();
    }
  });

  test("E2E-5: logged_out (401) from phone sets connection_status='disconnected', keeps enabled=1, emits conversation-invalidated(account_status)", async () => {
    if (skipIfNoWorker("E2E-5 logged_out")) return;

    const dataDir = path.join(suiteTmpDir, "e2e5-logged-out");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({ autoRespondPing: true });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());

    try {
      const { loginOk, conn1 } = await pairWorkerViaMockEdge({
        worker,
        edge,
        attemptId: "att-e2e5",
        phoneNumber: "84901234570",
      });
      const accountId = Number(loginOk.data.accountId);

      // Simulate phone unlinking the companion device
      conn1.sendLoggedOut("device_removed");

      const evInv = await worker.waitFor(
        (m) =>
          m.event === "conversation-invalidated" &&
          m.data?.channel === "whatsapp" &&
          m.data?.reason === "account_status",
        10000,
      );
      expect(evInv.data.channel).toBe("whatsapp");
      expect(evInv.data.reason).toBe("account_status");

      const rdb = new Database(dbPath, { readonly: true });
      try {
        const acc = rdb
          .query("SELECT connection_status, enabled, last_error FROM channel_accounts WHERE id = ?")
          .get(accountId) as { connection_status: string; enabled: number; last_error: string | null };
        expect(acc.connection_status).toBe("disconnected");
        expect(acc.enabled).toBe(1); // MUST remain enabled=1 per Gate 0 B1!

        const sess = rdb
          .query("SELECT is_valid FROM whatsapp_sessions WHERE channel_account_id = ?")
          .get(accountId) as { is_valid: number };
        expect(sess.is_valid).toBe(0);
      } finally {
        rdb.close();
      }
    } finally {
      expect(await worker.close()).toBe(0);
      await edge.close();
    }
  });
});
