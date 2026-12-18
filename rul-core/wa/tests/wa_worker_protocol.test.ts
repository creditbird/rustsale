// RS #385 (M4a): Black-box E2E Protocol / Signal / Media / Campaign / Login test suite for `rustsale-wa-worker`
// plus self-contained loopback tests of `mock_wa_edge.ts`.
//
// Run:
//   bun test rul-core/wa/tests/wa_worker_protocol.test.ts
//   RUSTSALE_WA_WORKER_BIN=/path/to/rustsale-wa-worker bun test rul-core/wa/tests/wa_worker_protocol.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  generateSignalPeerKeys,
  initLegacyDb,
  mergeNonNullJson,
  MockSenderKeyGroup,
  MockSignalSession,
  MockWaEdgeClient,
  MockWaEdgeServer,
  openSqlite,
  pbMap,
  peerKeysToBundle,
  renderSpintaxTemplate,
  resolveWaWorkerBin,
  SAMPLE_JPEG_BYTES,
  SAMPLE_PNG_BYTES,
  signPairDeviceResponse,
  spawnWaWorker,
  type WaNode,
  waUnpad,
  wbDecodePacket,
  wbEncodePacket,
  x25519Pub,
  xedSign,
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

describe("mock_wa_edge: self-contained loopback TLS WSS + Noise_XX + WABinary v3 + Signal v3 + waproto", () => {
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

  test("2. Full loopback QR pair (pair-device -> pair-success -> pair-device-sign -> 515 -> Login) + strict TLS/Noise + dual env", async () => {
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
      // Verify dual env contract contains both Toro's RUSTSALE_WA_WS_* and RUSTSALE_WA_EDGE_*
      const env = edge.workerEnv();
      expect(env.RUSTSALE_WA_WS_HOST).toBe("127.0.0.1");
      expect(env.RUSTSALE_WA_WS_PORT).toBe(String(edge.port));
      expect(env.RUSTSALE_WA_WS_CA).toBe(edge.certPath);
      expect(env.RUSTSALE_WA_WS_ROOT_KEY).toBe(edge.noiseRootPubHex);
      expect(env.RUSTSALE_WA_WS_INSECURE_LOOPBACK).toBe("1");
      expect(env.RUSTSALE_WA_QR_TTL_MS).toBe("1000");
      expect(env.RUSTSALE_WA_EDGE_HOST).toBe("127.0.0.1");
      expect(env.RUSTSALE_WA_EDGE_PORT).toBe(String(edge.port));
      expect(env.RUSTSALE_WA_EDGE_URL).toBe(edge.wsUrl);
      expect(env.RUSTSALE_WA_CA_CERT).toBe(edge.certPath);
      expect(env.RUSTSALE_WA_NOISE_ROOT_PUB).toBe(edge.noiseRootPubHex);
      expect(env.RUSTSALE_WA_CDN_BASE_URL).toBe(edge.cdnBaseUrl);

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
      expect(edge.uploadedPreKeys.length).toBeGreaterThanOrEqual(1);
    } finally {
      await edge.close();
    }
  }, 15000);

  test("3. Loopback fail-closed Noise cert forgery, B5 pair error, B2 5 media types, outbound CDN+ack/receipt & logged_out 401", async () => {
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

    const fixtures = makeMediaFixtures();
    const edge = await MockWaEdgeServer.start({
      autoRespondMediaConn: true,
      autoAckOutbound: true,
      autoDeliveryReceiptOutbound: true,
      onConn: async (conn) => {
        if (conn.index === 0) {
          conn.sendPairError("pair-err-1", 408, "pair-timeout");
          return;
        }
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
        receivedSummaries.push({
          id: stanza.attrs.id,
          from: stanza.attrs.from,
          participant: stanza.attrs.participant,
          summary,
        });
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
  }, 15000);

  test("4. Loopback PreKey IQ (encrypt upload/fetch), Signal v3 1:1 (pkmsg/msg), Group SenderKey (SKDM+skmsg), Reaction, Revoke & Receipts", async () => {
    const clientKeys = generateSignalPeerKeys("84901234567@s.whatsapp.net", 2002);
    const peerJid = "84908887777@s.whatsapp.net";
    const groupJid = "120363025246125486@g.us";
    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondPreKey: true,
    });

    try {
      const c = await MockWaEdgeClient.connect({
        host: edge.host,
        port: edge.port,
        caCertPath: edge.certPath,
        noiseRootPub: edge.noiseRootPub,
        nowSec: edge.nowSec,
        clientStaticPriv: crypto.randomBytes(32),
        clientPayload: buildLoginClientPayload({ username: 84901234567n, device: 12 }),
      });
      const conn = await edge.waitForConnection(0);

      // 4a. Client uploads PreKey bundle via <iq type="set" xmlns="encrypt">
      const regBuf = Buffer.alloc(4);
      regBuf.writeUInt32BE(clientKeys.registrationId);
      const spkIdBuf = Buffer.from([0, 0, clientKeys.signedPreKeyId]);
      const opkIdBuf = Buffer.from([0, 0, clientKeys.oneTimePreKeyId]);
      c.sendNode({
        tag: "iq",
        attrs: { id: "pk-upload-1", type: "set", xmlns: "encrypt", to: "s.whatsapp.net" },
        content: [
          { tag: "registration", attrs: {}, content: regBuf },
          { tag: "type", attrs: {}, content: Buffer.from([0x05]) },
          { tag: "identity", attrs: {}, content: clientKeys.identityPub },
          {
            tag: "skey",
            attrs: {},
            content: [
              { tag: "id", attrs: {}, content: spkIdBuf },
              { tag: "value", attrs: {}, content: clientKeys.signedPreKeyPub },
              { tag: "signature", attrs: {}, content: clientKeys.signedPreKeySig },
            ],
          },
          {
            tag: "list",
            attrs: {},
            content: [
              {
                tag: "key",
                attrs: {},
                content: [
                  { tag: "id", attrs: {}, content: opkIdBuf },
                  { tag: "value", attrs: {}, content: clientKeys.oneTimePreKeyPub },
                ],
              },
            ],
          },
        ],
      });
      const upRes = await c.nextNode();
      expect(upRes.tag).toBe("iq");
      expect(upRes.attrs.id).toBe("pk-upload-1");
      expect(upRes.attrs.type).toBe("result");
      const capturedBundle = edge.latestClientPreKeyBundle()!;
      expect(capturedBundle).toBeTruthy();
      expect(capturedBundle.identityPub.equals(clientKeys.identityPub)).toBe(true);
      expect(capturedBundle.oneTimePreKeyId).toBe(clientKeys.oneTimePreKeyId);

      // 4b. Client fetches peer PreKey bundle via <iq type="get" xmlns="encrypt">
      c.sendNode({
        tag: "iq",
        attrs: { id: "pk-fetch-1", type: "get", xmlns: "encrypt", to: "s.whatsapp.net" },
        content: [{ tag: "key", attrs: {}, content: [{ tag: "user", attrs: { jid: peerJid } }] }],
      });
      const fetchRes = await c.nextNode();
      expect(fetchRes.tag).toBe("iq");
      expect(fetchRes.attrs.id).toBe("pk-fetch-1");
      expect(fetchRes.attrs.type).toBe("result");
      const listNode = (fetchRes.content as WaNode[])[0]!;
      const userNode = (listNode.content as WaNode[])[0]!;
      expect(userNode.attrs.jid).toBe(peerJid);
      expect(edge.preKeyFetchRequests.length).toBe(1);

      // 4c. Server pushes real Signal v3 1:1 pkmsg + follow-up msg (reaction + revoke)
      const peerKeys = edge.getOrCreatePeerKeys(peerJid);
      const peerSess = MockSignalSession.initAlice(peerKeys, capturedBundle);

      conn.sendInboundSignal1to1({
        id: "SIG-1TO1-1",
        from: peerJid,
        notify: "Khach Signal",
        session: peerSess,
        protoBytes: encodeWaTextMessage("Xin chao qua Signal v3 X3DH!"),
      });
      const st1 = await c.nextNode();
      const enc1 = (st1.content as WaNode[]).find((n) => n.tag === "enc")!;
      expect(enc1.attrs.type).toBe("pkmsg");
      const bob = MockSignalSession.initBobAndDecrypt(clientKeys, enc1.content as Buffer);
      const dec1 = decodeWaMessageSummary(waUnpad(bob.plaintext));
      expect(dec1.kind).toBe("text");
      expect(dec1.text).toBe("Xin chao qua Signal v3 X3DH!");

      // Bob replies -> Alice decrypts -> Alice's next message is Whisper `msg` (not `pkmsg`)
      const replyEnc = bob.session.encrypt(Buffer.from("reply-ratchet"));
      expect(peerSess.decryptSignalMessage(replyEnc.wire).toString()).toBe("reply-ratchet");

      // Reaction over Whisper `msg`
      conn.sendInboundSignal1to1({
        id: "SIG-REACT-2",
        from: peerJid,
        session: peerSess,
        protoBytes: encodeWaReactionMessage({
          remoteJid: peerJid,
          fromMe: false,
          targetId: "SIG-1TO1-1",
          emoji: "❤️",
          senderTimestampMs: Date.now(),
        }),
      });
      const st2 = await c.nextNode();
      const enc2 = (st2.content as WaNode[]).find((n) => n.tag === "enc")!;
      expect(enc2.attrs.type).toBe("msg");
      const dec2 = decodeWaMessageSummary(waUnpad(bob.session.decryptSignalMessage(enc2.content as Buffer)));
      expect(dec2.kind).toBe("reaction");
      expect(dec2.text).toBe("❤️");

      // Revoke over Whisper `msg`
      conn.sendInboundSignal1to1({
        id: "SIG-REVOKE-3",
        from: peerJid,
        session: peerSess,
        protoBytes: encodeWaRevokeMessage({
          remoteJid: peerJid,
          fromMe: false,
          targetId: "SIG-1TO1-1",
        }),
      });
      const st3 = await c.nextNode();
      const enc3 = (st3.content as WaNode[]).find((n) => n.tag === "enc")!;
      const dec3 = decodeWaMessageSummary(waUnpad(bob.session.decryptSignalMessage(enc3.content as Buffer)));
      expect(dec3.kind).toBe("revoke");

      // 4d. Group inbound (`skmsg` + `SenderKeyDistributionMessage`)
      const group = new MockSenderKeyGroup(groupJid, 0x2468ace0);
      conn.sendInboundGroupWithSkdm({
        id: "SIG-GRP-4",
        groupJid,
        participant: peerJid,
        notify: "Khach Signal",
        peerSession: peerSess,
        group,
        protoBytes: encodeWaTextMessage("Tin nhan nhom SenderKey v3!"),
      });
      const st4 = await c.nextNode();
      expect(st4.attrs.from).toBe(groupJid);
      expect(st4.attrs.participant).toBe(peerJid);
      const kids4 = st4.content as WaNode[];
      const skdmEnc = kids4.find((n) => n.tag === "enc" && n.attrs.type !== "skmsg")!;
      const skmEnc = kids4.find((n) => n.tag === "enc" && n.attrs.type === "skmsg")!;
      const skdmWrap = pbMap(waUnpad(bob.session.decryptSignalMessage(skdmEnc.content as Buffer)));
      const skdmInner = pbMap(skdmWrap.get(2)!.bytes!);
      expect(skdmInner.get(1)!.bytes!.toString("utf8")).toBe(groupJid);
      const axolotlSkdm = skdmInner.get(2)!.bytes!;
      const grpPt = waUnpad(MockSenderKeyGroup.decryptWithSkdm(axolotlSkdm, skmEnc.content as Buffer));
      expect(decodeWaMessageSummary(grpPt).text).toBe("Tin nhan nhom SenderKey v3!");

      // 4e. Receipts (delivery + read)
      conn.sendReceipt("OUT-RCPT-1", peerJid, "delivery");
      conn.sendReceipt("OUT-RCPT-1", peerJid, "read");
      const rDel = await c.nextNode();
      const rRead = await c.nextNode();
      expect(rDel.tag).toBe("receipt");
      expect(rDel.attrs.type).toBe("delivery");
      expect(rRead.tag).toBe("receipt");
      expect(rRead.attrs.type).toBe("read");

      c.close();
      expect(edge.errors).toEqual([]);
    } finally {
      await edge.close();
    }
  }, 15000);

  test("5. Parity helpers: mergeNonNullJson (anti-history-sync null wipe), nested spintax, legacy_schema.sql boot", () => {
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

    const dbDir = path.join(suiteTmpDir, "self-schema-check");
    const dbPath = initLegacyDb(dbDir);
    expect(fs.statSync(dbDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    const db = openSqlite(dbPath, { readonly: true });
    const busyRow = db.query("PRAGMA busy_timeout").get() as Record<string, number> | null;
    expect(busyRow ? Object.values(busyRow)[0] : 0).toBe(5000);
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
      "message_reactions",
      "message_receipts",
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
  test("E2E-0: Real CLI (--data-dir) & 7 NDJSON ops contract (ping, engine.info, whatsappQrImage, cancelWhatsappQr, error codes)", async () => {
    if (skipIfNoWorker("E2E-0 IPC contract")) return;

    const dataDir = path.join(suiteTmpDir, "e2e0-ipc");
    initLegacyDb(dataDir);
    const worker = spawnWaWorker(waWorkerBin!, dataDir);

    try {
      worker.send({ id: "p-1", op: "ping" });
      expect(await worker.waitFor((m) => m.id === "p-1")).toEqual({ id: "p-1", ok: "pong" });

      worker.send({ id: 2, op: "engine.info" });
      const info = await worker.waitFor((m) => m.id === 2);
      expect(info.ok).toEqual({ name: "rustsale-wa-worker", version: "0.1.0", protocol: 1 });

      worker.send({
        id: 3,
        op: "conversationNetwork.whatsappQrImage",
        args: { qr_raw: "2@abc,def,ghi,jkl" },
      });
      const qrImg = await worker.waitFor((m) => m.id === 3);
      expect(qrImg.ok).toEqual({ qr_code: "2@abc,def,ghi,jkl", format: "raw" });

      worker.send({
        id: 4,
        op: "conversationNetwork.cancelWhatsappQr",
        args: { attempt_id: "nonexistent-att" },
      });
      expect(await worker.waitFor((m) => m.id === 4)).toEqual({ id: 4, ok: null });

      worker.send({
        id: 5,
        op: "conversationNetwork.startWhatsappQr",
        args: { attempt_id: "../escape" },
      });
      const badArgs = await worker.waitFor((m) => m.id === 5);
      expect(badArgs.err.code).toBe(-100);

      worker.send({ id: 6, op: "unknown.op", args: {} });
      const unsup = await worker.waitFor((m) => m.id === 6);
      expect(unsup.err.code).toBe(-104);

      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
    }
  }, 15000);

  test("E2E-1: QR pairing (whatsapp-qr-code sequence++ -> whatsapp-login-success -> DB + session_<key>.db v2 0600)", async () => {
    if (skipIfNoWorker("E2E-1 QR pairing")) return;

    const dataDir = path.join(suiteTmpDir, "e2e1-qr-pair");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({ autoRespondPing: true, autoRespondPreKey: true });
    const worker = spawnWaWorker(
      waWorkerBin!,
      dataDir,
      edge.workerEnv({ RUSTSALE_WA_QR_TTL_MS: "1000" }),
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

      // Push 3 rotating QR refs -> expect sequence strictly increasing (1 -> 2 via RUSTSALE_WA_QR_TTL_MS=1000)
      const pdIq = conn0.sendPairDevice(["REF-E2E-1", "REF-E2E-2", "REF-E2E-3"]);
      await conn0.waitPairDeviceAck(pdIq, 8000);

      const evQr1 = await worker.waitFor(
        (m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId,
        10000,
      );
      expect(evQr1.data.sequence).toBe(1);
      expect(evQr1.data.expiresInSec).toBeGreaterThan(0);
      expect(String(evQr1.data.qrRaw).startsWith("REF-E2E-1,")).toBe(true);

      const evQr2 = await worker.waitFor(
        (m) =>
          m.event === "whatsapp-qr-code" &&
          m.data?.attemptId === attemptId &&
          Number(m.data?.sequence) > Number(evQr1.data.sequence),
        5000,
      );
      expect(evQr2.data.sequence).toBe(2);
      expect(String(evQr2.data.qrRaw).startsWith("REF-E2E-2,")).toBe(true);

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
      const db = openSqlite(dbPath, { readonly: true });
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

      const sdb = openSqlite(sessDbPath, { readonly: true });
      const uv = sdb.query("PRAGMA user_version").get() as { user_version: number };
      sdb.close();
      expect(uv.user_version).toBe(2);

      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);

  test("E2E-2 (B5): Pair rejection / timeout / tampered ADV emits whatsapp-login-error {attemptId, error} and cleans temp DB", async () => {
    if (skipIfNoWorker("E2E-2 B5 login error")) return;

    const dataDir = path.join(suiteTmpDir, "e2e2-b5-err");
    initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      onConn: async (conn) => {
        const iqId = conn.sendPairDevice(["REF-FAIL-1"]);
        try {
          await conn.waitPairDeviceAck(iqId, 4000);
        } catch {}
        // Simulate server rejection / stream timeout during pairing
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

      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);

  test("RS #462: a refused TCP connect emits a distinct Vietnamese reason with the raw code -60 (not the generic -64)", async () => {
    if (skipIfNoWorker("RS462 tcp refused")) return;

    const dataDir = path.join(suiteTmpDir, "rs462-tcp");
    initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({ onConn: async () => {} });
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const freePort = probe.port;
    probe.stop(true); // nothing listens on this port any more -> ECONNREFUSED
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv({ RUSTSALE_WA_WS_PORT: String(freePort) }));
    try {
      const attemptId = "att-rs462-tcp";
      worker.send({ id: 2, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
      expect(await worker.waitFor((m) => m.id === 2)).toEqual({ id: 2, ok: null });
      const evErr = await worker.waitFor((m) => m.event === "whatsapp-login-error" && m.data?.attemptId === attemptId, 12000);
      expect(evErr.data.error).toContain("Không kết nối được tới máy chủ WhatsApp");
      expect(evErr.data.error).toContain("(-60)");
      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);

  test("RS #462: the server closing right after the handshake (stale client revision) says so, with the raw code, instead of 'connection error (-64)'", async () => {
    if (skipIfNoWorker("RS462 reject after handshake")) return;

    const dataDir = path.join(suiteTmpDir, "rs462-reject");
    initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      onConn: async (conn) => {
        conn.closeWs(1008);
      },
    });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());
    try {
      const attemptId = "att-rs462-reject";
      worker.send({ id: 2, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
      expect(await worker.waitFor((m) => m.id === 2)).toEqual({ id: 2, ok: null });
      const evErr = await worker.waitFor((m) => m.event === "whatsapp-login-error" && m.data?.attemptId === attemptId, 12000);
      expect(evErr.data.error).not.toBe("WhatsApp connection error (-64)");
      expect(evErr.data.error).toMatch(/đóng kết nối ngay sau bắt tay|Mất kết nối|Bắt tay/);
      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);

  test("E2E-3 (B2): Inbound 5 media types via Signal 1:1 (merge_non_null_json + thumbnail data-URL) & Outbound text + attachments-spool media via message_outbox_jobs", async () => {
    if (skipIfNoWorker("E2E-3 B2 media & outbox")) return;

    const dataDir = path.join(suiteTmpDir, "e2e3-b2-media");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondMediaConn: true,
      autoRespondPreKey: true,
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

      const workerBundle = edge.latestClientPreKeyBundle()!;
      expect(workerBundle).toBeTruthy();
      const peerKeys = edge.getOrCreatePeerKeys(peerJid);
      const peerSess = MockSignalSession.initAlice(peerKeys, workerBundle);

      // 1. Push all 5 B2 inbound media messages via real Signal 1:1 encryption
      conn1.sendInboundSignal1to1({ id: fixtures.image.id, from: peerJid, notify: "Khach Media", type: "media", session: peerSess, protoBytes: fixtures.image.proto });
      conn1.sendInboundSignal1to1({ id: fixtures.video.id, from: peerJid, type: "media", session: peerSess, protoBytes: fixtures.video.proto });
      conn1.sendInboundSignal1to1({ id: fixtures.audio.id, from: peerJid, type: "media", session: peerSess, protoBytes: fixtures.audio.proto });
      conn1.sendInboundSignal1to1({ id: fixtures.document.id, from: peerJid, type: "media", session: peerSess, protoBytes: fixtures.document.proto });
      conn1.sendInboundSignal1to1({ id: fixtures.sticker.id, from: peerJid, type: "media", session: peerSess, protoBytes: fixtures.sticker.proto });

      const checkDb = openSqlite(dbPath, { readonly: true });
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

        // 2. Replay same image provider_message_id WITHOUT media_key/direct_path (History Sync)
        conn1.sendInboundSignal1to1({
          id: fixtures.image.id,
          from: peerJid,
          type: "media",
          session: peerSess,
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
        expect(imgRowsAfter.length).toBe(1);
        const mergedMeta = JSON.parse(imgRowsAfter[0]!.metadata_json);
        expect(mergedMeta.media_key).toBe(fixtures.image.mediaKeyB64);
        expect(mergedMeta.direct_path).toBe(fixtures.image.directPath);
      } finally {
        checkDb.close();
      }

      // 3. Seed message_outbox_jobs directly (matching real v4 outbox split with media-worker)
      const spoolDir = path.join(dataDir, "attachments-spool");
      fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
      const spoolImgPath = path.join(spoolDir, "e2e3-outbound.jpg");
      fs.writeFileSync(spoolImgPath, SAMPLE_JPEG_BYTES, { mode: 0o600 });

      const wdb = openSqlite(dbPath);
      const now = new Date().toISOString();
      const conv = wdb
        .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
        .get(accountId, peerJid) as { id: number };
      expect(conv).toBeTruthy();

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
      const rdb = openSqlite(dbPath, { readonly: true });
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

      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);

  test("E2E-4: Signal 1:1 (pkmsg/msg), Group (skmsg+SKDM), Reaction, Revoke & Receipts -> messages/reactions/receipts/events", async () => {
    if (skipIfNoWorker("E2E-4 Signal 1:1/group/reaction/revoke/receipt")) return;

    const dataDir = path.join(suiteTmpDir, "e2e4-signal-events");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondPreKey: true,
      autoAckOutbound: true,
    });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());

    try {
      const { loginOk, conn1 } = await pairWorkerViaMockEdge({
        worker,
        edge,
        attemptId: "att-e2e4-sig",
        phoneNumber: "84901234571",
      });
      const accountId = Number(loginOk.data.accountId);
      const peerJid = "84907771111@s.whatsapp.net";
      const groupJid = "120363025246125486@g.us";

      const workerBundle = edge.latestClientPreKeyBundle()!;
      const peerKeys = edge.getOrCreatePeerKeys(peerJid);
      const peerSess = MockSignalSession.initAlice(peerKeys, workerBundle);

      // 1. Signal 1:1 inbound text (`pkmsg`) -> expect DB row + conversation-message-delta + conversation-invalidated(message)
      conn1.sendInboundSignal1to1({
        id: "E2E4-DM-1",
        from: peerJid,
        notify: "Anh Tuan",
        session: peerSess,
        protoBytes: encodeWaTextMessage("Chao shop, cho hoi gia!"),
      });
      const dmDelta = await worker.waitFor(
        (m) =>
          m.event === "conversation-message-delta" &&
          m.data?.channel === "whatsapp" &&
          m.data?.message?.providerMessageId === "E2E4-DM-1",
        10000,
      );
      expect(dmDelta.data.message.textContent).toBe("Chao shop, cho hoi gia!");
      // RS #401 M2: avatar key is always present on the delta; unknown avatar is null, never "".
      expect("senderAvatarUrl" in dmDelta.data.message).toBe(true);
      expect(dmDelta.data.message.senderAvatarUrl).toBeNull();
      // RS #399/#401: QI_DELTA now selects `localPath` per attachment (null when blank); a text message carries an empty list.
      expect(dmDelta.data.message.attachments).toEqual([]);

      // 2. Group inbound (`skmsg` + `SenderKeyDistributionMessage`)
      const group = new MockSenderKeyGroup(groupJid, 0x11223344);
      conn1.sendInboundGroupWithSkdm({
        id: "E2E4-GRP-2",
        groupJid,
        participant: peerJid,
        notify: "Anh Tuan",
        peerSession: peerSess,
        group,
        protoBytes: encodeWaTextMessage("Tin nhom SenderKey!"),
      });
      const grpDelta = await worker.waitFor(
        (m) =>
          m.event === "conversation-message-delta" &&
          m.data?.message?.providerMessageId === "E2E4-GRP-2",
        10000,
      );
      expect(grpDelta.data.message.textContent).toBe("Tin nhom SenderKey!");

      // 3. Reaction on E2E4-DM-1 -> expect message_reactions row + conversation-invalidated(reaction)
      conn1.sendInboundSignal1to1({
        id: "E2E4-REACT-3",
        from: peerJid,
        session: peerSess,
        protoBytes: encodeWaReactionMessage({
          remoteJid: peerJid,
          fromMe: false,
          targetId: "E2E4-DM-1",
          emoji: "👍",
          senderTimestampMs: Date.now(),
        }),
      });
      await worker.waitFor(
        (m) =>
          m.event === "conversation-invalidated" &&
          m.data?.channel === "whatsapp" &&
          m.data?.reason === "reaction",
        10000,
      );

      // 4. Revoke E2E4-DM-1 -> expect messages.status = 'removed'
      conn1.sendInboundSignal1to1({
        id: "E2E4-REV-4",
        from: peerJid,
        session: peerSess,
        protoBytes: encodeWaRevokeMessage({
          remoteJid: peerJid,
          fromMe: false,
          targetId: "E2E4-DM-1",
        }),
      });

      // 5. Outbound receipt progression: delivered -> read
      const wdb = openSqlite(dbPath);
      const now = new Date().toISOString();
      const dmConv = wdb
        .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
        .get(accountId, peerJid) as { id: number };
      const outMsgId = Number(
        wdb
          .query(
            `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, provider_message_id, ingested_at, status)
             VALUES (?, 'outbound', 'text', 'Da nhan don', '{}', 'E2E4-OUT-5', ?, 'sent')`,
          )
          .run(dmConv.id, now).lastInsertRowid,
      );
      wdb.close();

      conn1.sendReceipt("E2E4-OUT-5", peerJid, "delivery");
      conn1.sendReceipt("E2E4-OUT-5", peerJid, "read");
      await worker.waitFor(
        (m) =>
          m.event === "conversation-invalidated" &&
          m.data?.channel === "whatsapp" &&
          m.data?.reason === "receipt",
        10000,
      );

      const rdb = openSqlite(dbPath, { readonly: true });
      try {
        await pollUntil(
          () => {
            const m1 = rdb
              .query("SELECT status FROM messages WHERE provider_message_id = 'E2E4-DM-1'")
              .get() as { status: string } | null;
            const m5 = rdb
              .query("SELECT status FROM messages WHERE id = ?")
              .get(outMsgId) as { status: string } | null;
            return m1?.status === "removed" && m5?.status === "read";
          },
          10000,
          100,
          "revoke + read receipt applied",
        );

        const reactRow = rdb
          .query(
            `SELECT r.reaction FROM message_reactions r
             JOIN messages m ON m.id = r.message_id
             WHERE m.provider_message_id = 'E2E4-DM-1'`,
          )
          .get() as { reaction: string } | null;
        expect(reactRow?.reaction).toBe("👍");
      } finally {
        rdb.close();
      }

      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);

  test("E2E-5 (B4): Campaign outreach with spintax emits STRICTLY 0 conversation-message-delta events", async () => {
    if (skipIfNoWorker("E2E-5 B4 campaign zero delta")) return;

    const dataDir = path.join(suiteTmpDir, "e2e5-b4-campaign");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondPreKey: true,
      autoAckOutbound: true,
    });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());

    try {
      const { loginOk } = await pairWorkerViaMockEdge({
        worker,
        edge,
        attemptId: "att-e2e5-camp",
        phoneNumber: "84901234569",
      });
      const accountId = Number(loginOk.data.accountId);

      const wdb = openSqlite(dbPath);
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

      const rdb = openSqlite(dbPath, { readonly: true });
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

      await new Promise((r) => setTimeout(r, 300));
      const deltasAfter = worker.eventsByName("conversation-message-delta");
      expect(deltasAfter.length - deltaCountBefore).toBe(0);

      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);

  test("E2E-6: logged_out (401) from phone sets connection_status='disconnected', keeps enabled=1, emits conversation-invalidated(account_status)", async () => {
    if (skipIfNoWorker("E2E-6 logged_out")) return;

    const dataDir = path.join(suiteTmpDir, "e2e6-logged-out");
    const dbPath = initLegacyDb(dataDir);
    const edge = await MockWaEdgeServer.start({ autoRespondPing: true, autoRespondPreKey: true });
    const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv());

    try {
      const { loginOk, conn1 } = await pairWorkerViaMockEdge({
        worker,
        edge,
        attemptId: "att-e2e6",
        phoneNumber: "84901234570",
      });
      const accountId = Number(loginOk.data.accountId);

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

      const rdb = openSqlite(dbPath, { readonly: true });
      try {
        const acc = rdb
          .query("SELECT connection_status, enabled, last_error FROM channel_accounts WHERE id = ?")
          .get(accountId) as { connection_status: string; enabled: number; last_error: string | null };
        expect(acc.connection_status).toBe("disconnected");
        expect(acc.enabled).toBe(1);

        const sess = rdb
          .query("SELECT is_valid FROM whatsapp_sessions WHERE channel_account_id = ?")
          .get(accountId) as { is_valid: number };
        expect(sess.is_valid).toBe(0);
      } finally {
        rdb.close();
      }

      expect(await worker.close()).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 25000);
});
