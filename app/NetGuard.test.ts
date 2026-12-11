import { expect, test } from "nsh/test";
import { type FetchFn, NetError, assertAllowedUrl, guardedFetch, guardedRequest, parseHttpsUrl, redact, sayFor } from "./stores/netGuard";

const ok: FetchFn = async () => ({ ok: true, status: 200, text: async () => "{}", arrayBuffer: async () => new ArrayBuffer(0) });

test("redact removes the token, its encoded form, bearer headers and token query values", () => {
  const out = redact("GET https://x/?access_token=EAAsecret1&a=b failed; Bearer EAAsecret1; raw EAAsecret1; enc a%2Bb%3D", ["EAAsecret1", "a+b="]);
  expect(out).not.toContain("EAAsecret1");
  expect(out).not.toContain("a%2Bb%3D");
  expect(out).toContain("access_token=[REDACTED]");
  expect(out).toContain("Bearer [REDACTED]");
  expect(out).toContain("&a=b");
});

test("redact leaves very short secrets alone instead of mangling the text", () => {
  expect(redact("abc abc", ["ab"])).toBe("abc abc");
});

test("only plain https URLs of an allowed host pass", () => {
  assertAllowedUrl("https://graph.facebook.com/v26.0/me?fields=id", ["graph.facebook.com"]);
  for (const bad of [
    "http://graph.facebook.com/v26.0/me",
    "https://graph.facebook.com.evil.test/v26.0/me",
    "https://graph.facebook.com@evil.test/v26.0/me",
    "https://evil.test/graph.facebook.com",
    "https://graph.facebook.com:8443/x",
    "ftp://graph.facebook.com/x",
  ]) {
    expect(() => assertAllowedUrl(bad, ["graph.facebook.com"])).toThrow();
  }
  expect(parseHttpsUrl("https://Graph.Facebook.com/a?b=1")).toEqual({ host: "graph.facebook.com", path: "/a", query: "b=1" });
});

test("a call goes out with redirect: error and the given headers", async () => {
  let seen: { url: string; init?: Record<string, unknown> } | null = null;
  const spy: FetchFn = async (url, init) => {
    seen = { url, init: init as Record<string, unknown> };
    return ok(url, init);
  };
  await guardedFetch(spy, "https://graph.facebook.com/v26.0/me", { hosts: ["graph.facebook.com"], headers: { Authorization: "Bearer T" } });
  expect(seen).not.toBeNull();
  expect(seen!.init!.redirect).toBe("error");
  expect((seen!.init!.headers as Record<string, string>).Authorization).toBe("Bearer T");
});

test("a blocked host never reaches fetch", async () => {
  let called = false;
  const spy: FetchFn = async (url, init) => {
    called = true;
    return ok(url, init);
  };
  await expect(guardedFetch(spy, "https://evil.test/", { hosts: ["graph.facebook.com"] })).rejects.toMatchObject({ name: "NetError" });
  expect(called).toBe(false);
});

test("a thrown fetch error comes back as unavailable without the token", async () => {
  const boom: FetchFn = async (url) => {
    throw new Error(`connect failed for ${url}?access_token=EAAsecret9 with EAAsecret9`);
  };
  try {
    await guardedFetch(boom, "https://graph.facebook.com/x", { hosts: ["graph.facebook.com"], secrets: ["EAAsecret9"] });
    throw new Error("should have thrown");
  } catch (e) {
    expect(e instanceof NetError).toBe(true);
    const err = e as NetError;
    expect(err.code).toBe("unavailable");
    expect(err.message).not.toContain("EAAsecret9");
    expect(err.userMessage).not.toContain("EAAsecret9");
  }
});

test("sayFor gives the person's sentence for a NetError and nothing for other errors", () => {
  const e = new NetError("invalid_request", "log text", "Câu cho người dùng");
  expect(sayFor(e)).toEqual({ invalid_request: "Câu cho người dùng" });
  expect(sayFor(new Error("x"))).toEqual({});
});

test("guardedRequest: the timer covers the read, and the abort signal is fired", async () => {
  let signal: { aborted?: boolean } | undefined;
  const f: FetchFn = async (_url, init) => {
    signal = init?.signal as { aborted?: boolean };
    return ok(_url, init);
  };
  const started = Date.now();
  const never = guardedRequest(f, "https://graph.facebook.com/x", { hosts: ["graph.facebook.com"], timeoutMs: 30 }, () => new Promise<string>(() => undefined));
  await expect(never).rejects.toMatchObject({ code: "unavailable", name: "NetError" });
  expect(Date.now() - started).toBeLessThan(2000);
  if (signal) expect(signal.aborted).toBe(true);
});

test("guardedRequest: a read that finishes in time returns its value and a later timer does nothing", async () => {
  const value = await guardedRequest(ok, "https://graph.facebook.com/x", { hosts: ["graph.facebook.com"], timeoutMs: 30 }, async (res) => res.text());
  expect(value).toBe("{}");
});

test("guardedRequest: an error thrown by the read keeps the redaction", async () => {
  const f: FetchFn = async (url, init) => ok(url, init);
  try {
    await guardedRequest(f, "https://graph.facebook.com/x", { hosts: ["graph.facebook.com"], secrets: ["EAAsecret7"] }, async () => {
      throw new Error("read failed EAAsecret7");
    });
    throw new Error("should have thrown");
  } catch (e) {
    expect(e instanceof NetError).toBe(true);
    expect((e as NetError).message).not.toContain("EAAsecret7");
  }
});
