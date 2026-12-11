// Test helpers. Fixtures are synthetic (fixed header, fake signature, "fake" in every value): never real keys.
// Assertions go through `check()` so a failing case reports a label, never the key under test.

const b64 = (t: string): string => Buffer.from(t, "utf8").toString("base64url");

/** A made-up JWT with the given claims JSON. */
export function fakeJwt(claims: string): string {
  return `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64(claims)}.fake-signature`;
}

export const enc = b64;

/** Built at run time so no key-looking literal sits in the source (secret scanners stay quiet). */
export const FAKE_SECRET = ["sb_secret", "fake_guard_test_0001"].join("_");
export const FAKE_PUBLISHABLE = ["sb_publishable", "fake0123456789"].join("_");
export const ANON_JWT = fakeJwt('{"role":"anon","iss":"supabase"}');
export const SERVICE_JWT = fakeJwt('{"role":"service_role"}');
export const GOOD_URL = "https://p.supabase.co";

/** Throws `label` (never a value) when `cond` is false. */
export function check(cond: boolean, label: string): void {
  if (!cond) throw new Error(`failed: ${label}`);
}
