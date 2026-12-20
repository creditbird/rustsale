/**
 * RS #479 phase 1: known-answer tests of rul-core/wa/wl/wa_astate.wl (WhatsApp app-state key expansion, value / index / snapshot / patch
 * MAC, LTHash, key-share parsing). Nothing here touches a database or the network.
 *
 * The harness (wl/wa_astate_harness.wl -> tests/wa_astate_harness.rul) is linked with the vendored wa_crypto / wa_proto only and built into
 * a mkdtemp dir. Oracles, all independent of the Rul code:
 *   - tests/fixtures/appstate_vectors.json, produced by tests/fixtures/gen_appstate_vectors.go (Go stdlib, a copy of the pure functions of
 *     whatsmeow appstate hash.go / keys.go / lthash.go);
 *   - the whatsapp-rust `generate_patch_mac` vectors (WA Web oracle) hard-coded below;
 *   - node:crypto for HMAC-SHA512 and HKDF.
 *
 *   bun test rul-core/wa/tests/wa_astate_rs479.test.ts        (RUSTSALE_WA_ASTATE_HARNESS=/path/h to reuse a built harness)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const WA_DIR = path.resolve(import.meta.dir, "..");
const VEC = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures", "appstate_vectors.json"), "utf8"));

let tmp = "";
let harness = "";

function rulBin(): string {
  const r = spawnSync("bash", ["-c", "command -v rul || echo $HOME/.cargo/bin/rul"], { encoding: "utf8" });
  return r.stdout.trim().split("\n")[0]!;
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rs479-astate-"));
  const env = process.env.RUSTSALE_WA_ASTATE_HARNESS?.trim();
  if (env) {
    harness = env;
    return;
  }
  const rul = rulBin();
  const rl = path.join(tmp, "h.rl");
  const out = path.join(tmp, "h");
  const l = spawnSync(
    rul,
    ["link", "-O", path.join(WA_DIR, "vendor/wa_crypto.rul"), path.join(WA_DIR, "vendor/wa_proto.rul"), path.join(WA_DIR, "tests/wa_astate_harness.rul"), "--entry", "wa_astate_h::main", "-o", rl],
    { encoding: "utf8" },
  );
  if (l.status !== 0) throw new Error(`rul link failed: ${l.stderr}${l.stdout}`);
  const b = spawnSync(rul, ["build", "-O", rl, "-o", out], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`rul build failed: ${b.stderr}${b.stdout}`);
  harness = out;
}, 120_000);

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const hx = (s: string) => Buffer.from(s, "hex");
const be32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const be64 = (n: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

/** run one harness command; args are TLV encoded on stdin; returns [status, payload] */
function run(cmd: number, ...args: Buffer[]): { status: bigint; out: Buffer } {
  const input = Buffer.concat(args.map((a) => Buffer.concat([be32(a.length), a])));
  const r = spawnSync(harness, [String(cmd)], { input, maxBuffer: 64 << 20 });
  if (r.status !== 0 || !r.stdout || r.stdout.length < 8) throw new Error(`harness cmd ${cmd} failed rc=${r.status}: ${r.stderr}`);
  return { status: r.stdout.readBigInt64LE(0), out: Buffer.from(r.stdout.subarray(8)) };
}

const S = (s: string) => Buffer.from(s, "utf8");
const hmac = (alg: string, key: Buffer, ...d: Buffer[]) => {
  const h = crypto.createHmac(alg, key);
  for (const x of d) h.update(x);
  return h.digest();
};

describe("RS #479 app-state: crypto primitives", () => {
  test("HMAC-SHA512 equals node:crypto for key / message sizes around the block edges", () => {
    for (const kl of [0, 1, 32, 64, 127, 128]) {
      for (const ml of [0, 1, 63, 111, 112, 113, 127, 128, 129, 255, 1000]) {
        const key = crypto.randomBytes(kl);
        const msg = crypto.randomBytes(ml);
        const r = run(1, key, msg);
        expect(Number(r.status)).toBe(64);
        expect(r.out.equals(hmac("sha512", key, msg))).toBe(true);
      }
    }
  });

  test("HMAC-SHA512 rejects a key longer than the 128 B block", () => {
    expect(Number(run(1, crypto.randomBytes(129), S("x")).status)).toBeLessThan(0);
  });

  test("key expansion = HKDF-SHA256(no salt, 'WhatsApp Mutation Keys', 160 B), checked against whatsmeow (Go) and node:crypto", () => {
    const kd = hx(VEC.keyData);
    const r = run(2, kd);
    expect(Number(r.status)).toBe(160);
    expect(r.out.toString("hex")).toBe(VEC.keys);
    const node = Buffer.from(crypto.hkdfSync("sha256", kd, Buffer.alloc(0), "WhatsApp Mutation Keys", 160));
    expect(r.out.equals(node)).toBe(true);
  });

  test("value MAC matches whatsmeow generateContentMAC (SET and REMOVE, key id 1..255 B, data 0..500 B)", () => {
    for (const v of VEC.valueMacs) {
      const r = run(3, be32(Number(v.op)), hx(v.keyId), hx(v.data), hx(VEC.keyData));
      expect(Number(r.status)).toBe(32);
      expect(r.out.toString("hex")).toBe(v.mac);
    }
  });

  test("index MAC = HMAC-SHA256(indexKey, index) matches whatsmeow", () => {
    for (const v of VEC.indexMacs) {
      const r = run(4, hx(VEC.keyData), hx(v.index));
      expect(Number(r.status)).toBe(32);
      expect(r.out.toString("hex")).toBe(v.mac);
    }
  });

  test("snapshot MAC matches whatsmeow for all five collections", () => {
    expect(VEC.snapshotMacs.length).toBe(5);
    for (const v of VEC.snapshotMacs) {
      const r = run(5, hx(VEC.keyData), hx(v.lthash), hx(v.version), S(v.name));
      expect(Number(r.status)).toBe(32);
      expect(r.out.toString("hex")).toBe(v.mac);
    }
  });

  test("patch MAC matches whatsmeow for 0..4 mutation tails", () => {
    for (const v of VEC.patchMacs) {
      const r = run(6, hx(VEC.keyData), hx(v.head), hx(v.version), S(v.name));
      expect(Number(r.status)).toBe(32);
      expect(r.out.toString("hex")).toBe(v.mac);
    }
  });
});

describe("RS #479 app-state: value-MAC tail rule and the whatsapp-rust patch-MAC oracle", () => {
  const TAILS: Array<[number, number]> = [[0, 0], [1, 1], [8, 8], [15, 15], [16, 16], [17, 15], [20, 12], [31, 1], [32, 32], [33, 32], [64, 32]];
  test("tail length table (WA Web slice(len-32))", () => {
    for (const [len, want] of TAILS) expect(Number(run(8, be32(len)).status)).toBe(want);
  });

  /** builds head = snapshotMAC || tails the way the phase 2 caller will (tail = last tail_len bytes of each blob) */
  function head(snap: Buffer, blobs: Buffer[]): Buffer {
    const parts = [snap];
    for (const b of blobs) {
      const n = Number(run(8, be32(b.length)).status);
      parts.push(b.subarray(b.length - n));
    }
    return Buffer.concat(parts);
  }
  const rep = (b: number, n: number) => Buffer.alloc(n, b);
  const mut = (b: number) => Buffer.concat([rep(0, 16), rep(b, 32)]);

  test("whatsapp-rust vector 1: two 48 B blobs", () => {
    const r = run(11, rep(0xaa, 32), head(rep(0x11, 32), [mut(0x22), mut(0x33)]), be64(42), S("regular_high"));
    expect(r.out.toString("hex")).toBe("f0c524a5c5f1e2877788a6a14363816e829b5dc064bd96234bba5cb92727d3ec");
  });

  test("whatsapp-rust vector 2: a 16 B blob between two normal ones", () => {
    const r = run(11, rep(0xaa, 32), head(rep(0x11, 32), [mut(0x22), rep(0x44, 16), mut(0x33)]), be64(42), S("regular_high"));
    expect(r.out.toString("hex")).toBe("4a9e2c1ab1b4dbac593e4e88222a18d54bc5520946f8917d439a21108771dd04");
  });

  const K3 = hx("c18e344692effe59af62f7e5f603feecf669620eada0ce0f40780dbaa044035c");
  const SNAP3 = hx("5a7fa4c9ee13385d82a7ccf1163b6085aacff4193e6388add2f71c41668bb0d5");
  test("whatsapp-rust vector 3: a single 16 B blob", () => {
    const r = run(11, K3, head(SNAP3, [hx("c8ed12375c81a6cbf0153a5f84a9cef3")]), be64(253), S("regular_low"));
    expect(r.out.toString("hex")).toBe("ecfe951c2f66815234e19c5919258790351f414a638eed6a1a37288829df0a91");
  });

  const FIRST = hx("03284d7297bce1062b50759abfe4092e01264b7095badf04294e7398bde2072c51769bc0e50a2f54799ec3e80d32577c");
  const LAST = hx("03284d7297bce1062b50759abfe4092e02274c7196bbe0052a4f7499bee3082d52779cc1e60b30557a9fc4e90e33587d");
  test("whatsapp-rust vector 4: a 31 B blob between two normal ones (contributes 1 byte)", () => {
    const mid = hx("c8ed12375c81a6cbf0153a5f84a9cef3183d6287acd1f61b40658aafd4f91e");
    expect(mid.length).toBe(31);
    const r = run(11, K3, head(SNAP3, [FIRST, mid, LAST]), be64(253), S("regular_low"));
    expect(r.out.toString("hex")).toBe("0ca4713495777d8c3241c327a9def39c6e1d706a5796de78e6c43c0961e2d27e");
  });

  test("whatsapp-rust vector 5: a 0 B blob between two normal ones (contributes nothing)", () => {
    const r = run(11, K3, head(SNAP3, [FIRST, Buffer.alloc(0), LAST]), be64(253), S("regular_low"));
    expect(r.out.toString("hex")).toBe("5e8e0a53184e51a82b015b83d53c801cbc31fafe6f5f6e5781e5c37f01cfccd1");
  });

  test("a patch with no mutation is not the patch of one short blob (the 'empty patch' MAC)", () => {
    const empty = run(11, K3, head(SNAP3, []), be64(253), S("regular_low")).out.toString("hex");
    expect(empty.startsWith("73750b1d")).toBe(true);
    const one = run(11, K3, head(SNAP3, [hx("c8ed12375c81a6cbf0153a5f84a9cef3")]), be64(253), S("regular_low")).out.toString("hex");
    expect(one).not.toBe(empty);
  });

  test("patch MAC with a key that is not 32 B is refused", () => {
    expect(Number(run(11, rep(1, 31), rep(0, 32), be64(1), S("x")).status)).toBeLessThan(0);
  });
});

describe("RS #479 app-state: LTHash", () => {
  test("add / subtract sequences match whatsmeow lthash.go (40 additions wrap the 16-bit words, subtraction below zero wraps)", () => {
    for (const v of VEC.lthash) {
      const rem = Buffer.concat(v.remove.map(hx));
      const add = Buffer.concat(v.add.map(hx));
      const r = run(7, hx(v.state), rem, add);
      expect(Number(r.status)).toBe(0);
      expect(r.out.toString("hex")).toBe(v.result);
    }
  });

  test("a single item of 0 / 1 / 16 / 32 / 100 B, add and subtract", () => {
    for (const v of VEC.lthashItem) {
      const r = run(10, hx(v.state), hx(v.item), be32(v.sub));
      expect(Number(r.status)).toBe(0);
      expect(r.out.toString("hex")).toBe(v.result);
    }
  });

  test("add then subtract of the same items is the identity, and the order of additions does not matter", () => {
    const zero = Buffer.alloc(128);
    const items = Array.from({ length: 6 }, () => crypto.randomBytes(32));
    const added = run(7, zero, Buffer.alloc(0), Buffer.concat(items)).out;
    const rev = run(7, zero, Buffer.alloc(0), Buffer.concat([...items].reverse())).out;
    expect(added.equals(rev)).toBe(true);
    expect(added.equals(zero)).toBe(false);
    const back = run(7, added, Buffer.concat(items), Buffer.alloc(0)).out;
    expect(back.equals(zero)).toBe(true);
  });

  test("a state that is not 128 B is refused", () => {
    expect(Number(run(7, Buffer.alloc(127), Buffer.alloc(0), Buffer.alloc(0)).status)).toBeLessThan(0);
  });
});

// ---- AppStateSyncKeyShare parsing ----
const varint = (n: number) => {
  const b: number[] = [];
  while (n > 127) {
    b.push((n & 127) | 128);
    n = Math.floor(n / 128);
  }
  b.push(n);
  return Buffer.from(b);
};
const fld = (no: number, data: Buffer) => Buffer.concat([varint((no << 3) | 2), varint(data.length), data]);
const syncKey = (id: Buffer, data: Buffer) => fld(1, Buffer.concat([fld(1, fld(1, id)), fld(2, fld(1, data))]));
const share = (...keys: Buffer[]) => Buffer.concat(keys);

describe("RS #479 app-state: key-share parser", () => {
  const parse = (buf: Buffer) => {
    const r = run(9, buf);
    const keys: Array<{ id: string; data: string }> = [];
    if (Number(r.status) > 0) {
      let p = 0;
      for (let i = 0; i < Number(r.status); i++) {
        const il = r.out.readUInt32BE(p);
        const id = r.out.subarray(p + 4, p + 4 + il);
        p += 4 + il;
        const dl = r.out.readUInt32BE(p);
        const d = r.out.subarray(p + 4, p + 4 + dl);
        p += 4 + dl;
        keys.push({ id: id.toString("hex"), data: d.toString("hex") });
      }
    }
    return { n: Number(r.status), keys };
  };
  const id = (n: number, seed = 1) => Buffer.alloc(n, seed);
  const kd = (seed: number) => Buffer.alloc(32, seed);

  test("parses one and several valid keys", () => {
    expect(parse(share(syncKey(id(6), kd(9))))).toEqual({ n: 1, keys: [{ id: id(6).toString("hex"), data: kd(9).toString("hex") }] });
    const r = parse(share(syncKey(id(6, 1), kd(1)), syncKey(id(6, 2), kd(2)), syncKey(id(32, 3), kd(3))));
    expect(r.n).toBe(3);
    expect(r.keys.map((k) => k.data)).toEqual([kd(1).toString("hex"), kd(2).toString("hex"), kd(3).toString("hex")]);
  });

  test("key id must be 1..32 B and key data exactly 32 B: invalid keys are dropped, valid ones kept", () => {
    const r = parse(share(syncKey(id(0), kd(1)), syncKey(id(33), kd(2)), syncKey(id(6), Buffer.alloc(31, 3)), syncKey(id(6), Buffer.alloc(33, 4)), syncKey(id(6, 7), kd(5))));
    expect(r.n).toBe(1);
    expect(r.keys[0]!.data).toBe(kd(5).toString("hex"));
    expect(parse(share(syncKey(id(0), kd(1)))).n).toBe(0);
  });

  test("an empty share, unknown fields and a share with only invalid keys yield 0 keys", () => {
    expect(parse(Buffer.alloc(0)).n).toBe(0);
    expect(parse(fld(5, Buffer.from("zz"))).n).toBe(0);
  });

  test("at most 32 keys are taken", () => {
    const keys = Array.from({ length: 40 }, (_, i) => syncKey(id(4, i + 1), kd(i + 1)));
    expect(parse(share(...keys)).n).toBeLessThanOrEqual(32);
  });

  test("malformed protobuf (truncated length, bad varint) never crashes and reports no keys", () => {
    const good = share(syncKey(id(6), kd(1)));
    for (let cut = 1; cut < good.length; cut++) {
      const r = parse(good.subarray(0, cut));
      expect(r.n).toBeLessThanOrEqual(0);
    }
    expect(parse(Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f])).n).toBeLessThanOrEqual(0);
  });
});
