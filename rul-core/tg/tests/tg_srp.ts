// RS #499 M4: independent BigInt SRP (Telegram 2FA) server side + TL ids for the worker login tests (copied from tg-rl tests/login.test.ts).
import crypto from "node:crypto";
import { le32, le64, tlstr } from "./tg_mock";

export const ID = {
  exportLoginToken: 0xb7e085fe, importLoginToken: 0x95ac5ce4, sendCode: 0xa677244f, signIn: 0x8d52a951,
  getPassword: 0x548a30f5, checkPassword: 0xd18b4d16,
  loginToken: 0x629f1980, loginTokenMigrateTo: 0x068e9916, loginTokenSuccess: 0x390d5c5e,
  authorization: 0x2ea2c0d4, user: 0x4b46c37e, sentCode: 0x5e002502, sentCodeTypeApp: 0x3dbb5986,
  accountPassword: 0x957b50fb, kdf: 0x3a912d4a, updateShort: 0x78d4dec1, updateLoginToken: 0x564fe691,
};
export const authorization = (uid: bigint) => Buffer.concat([le32(ID.authorization), le32(0), le32(ID.user), le32(0), le32(0), le64(uid)]);
export const loginToken = (expires: number, tok: Buffer) => Buffer.concat([le32(ID.loginToken), le32(expires), tlstr(tok)]);
export const loginUpdate = () => Buffer.concat([le32(ID.updateShort), le32(ID.updateLoginToken), le32(Math.floor(Date.now() / 1000))]);
export const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const phoneHash = Buffer.from("0123456789abcdef0123");
export const sentCode = () => Buffer.concat([le32(ID.sentCode), le32(0), le32(ID.sentCodeTypeApp), le32(5), tlstr(phoneHash)]);

const P = BigInt("0x" + "c71caeb9c6b1c9048e6c522f70f13f73980d40238e3e21c14934d037563d930f48198a0aa7c14058229493d22530f4dbfa336f6e0ac925139543aed44cce7c3720fd51f69458705ac68cd4fe6b6b13abdc9746512969328454f18faf8c595f642477fe96bb2a941d5bcd1d4ac8cc49880708fa9b378e3c4f3a9060bee67cf9a4a4a695811051907e162753b56b0f6b410dba74d8a84b2a14b3144e0ef1284754fd17ed950d5965b4b9dd46582db1178d169c6bc465b0d6ff9ca3928fef5b9ae4e418fc15e83ebea0f87fa9ff5eed70050ded2849f47bf959d956850ce929851f0d8115f635b105ee2e4e15d04b2454bf6f4fadf034b10403119cd8e3b92fcc5b");
const sha = (...b: Buffer[]) => crypto.createHash("sha256").update(Buffer.concat(b)).digest();
const toBuf = (n: bigint, len = 256) => Buffer.from(n.toString(16).padStart(len * 2, "0"), "hex");
const fromBuf = (b: Buffer) => BigInt("0x" + b.toString("hex"));
function modpow(b: bigint, e: bigint, m: bigint) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
const xor = (a: Buffer, b: Buffer) => Buffer.from(a.map((v, i) => v ^ b[i]));

export function srpServer(password: string, g: number) {
  const salt1 = crypto.randomBytes(40), salt2 = crypto.randomBytes(16);
  const h1 = sha(salt1, Buffer.from(password), salt1);
  const h2 = sha(salt2, h1, salt2);
  const h3 = crypto.pbkdf2Sync(h2, salt1, 100000, 64, "sha512");
  const x = sha(salt2, h3, salt2);
  const G = BigInt(g);
  const v = modpow(G, fromBuf(x), P);
  const k = fromBuf(sha(toBuf(P), toBuf(G)));
  const b = fromBuf(crypto.randomBytes(256));
  const B = (k * v + modpow(G, b, P)) % P;
  const srpId = crypto.randomBytes(8).readBigInt64LE(0);
  const accountPassword = Buffer.concat([
    le32(ID.accountPassword), le32((1 << 2) | (1 << 3)),
    le32(ID.kdf), tlstr(salt1), tlstr(salt2), le32(g), tlstr(toBuf(P)),
    tlstr(toBuf(B)), le64(BigInt.asUintN(64, srpId)), tlstr("hint"),
    le32(0xd45ab096), le32(0x4a8537), tlstr(crypto.randomBytes(32)),   // new_algo, new_secure_algo (unknown), secure_random
  ]);
  const verify = (A: Buffer, M1: Buffer, id: bigint) => {
    if (id !== srpId) return false;
    const u = fromBuf(sha(A, toBuf(B)));
    const S = modpow((fromBuf(A) * modpow(v, u, P)) % P, b, P);
    const K = sha(toBuf(S));
    const want = sha(xor(sha(toBuf(P)), sha(toBuf(G))), sha(salt1), sha(salt2), A, toBuf(B), K);
    return want.equals(M1);
  };
  return { accountPassword, verify, salt1, salt2, B, srpId };
}
