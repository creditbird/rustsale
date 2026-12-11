import { expect, test } from "nsh/test";
import {
  type FacebookAccountStore,
  type SaveRequest,
  type TokenExchanger,
  TOKEN_EXPIRY_WARNING,
  discoverPages,
  intersectScopes,
  mapLegacyPermsToScopes,
  mapTasksToScopes,
  metaErrorIsRetryable,
  metaErrorMessage,
  parseAppPermissions,
  safeNextUrl,
  saveFacebookAccount,
  verifyPageToken,
} from "./stores/facebookNet";
import { type FetchFn, NetError } from "./stores/netGuard";

interface Call { url: string; auth: string | undefined; redirect: string | undefined }
type Reply = { status?: number; body: unknown } | (() => never);

/** A fake Graph: `routes` maps a URL prefix to a reply; the first prefix that matches wins. */
function graph(routes: Record<string, Reply | Reply[]>): { fetch: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const used: Record<string, number> = {};
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, auth: init?.headers?.Authorization, redirect: init?.redirect });
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    if (!key) return { ok: false, status: 404, text: async () => "{}", arrayBuffer: async () => new ArrayBuffer(0) };
    const entry = routes[key];
    const index = used[key] ?? 0;
    used[key] = index + 1;
    const reply = Array.isArray(entry) ? entry[Math.min(index, entry.length - 1)] : entry;
    if (typeof reply === "function") reply();
    const r = reply as { status?: number; body: unknown };
    const status = r.status ?? 200;
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return { ok: status >= 200 && status < 300, status, text: async () => text, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  return { fetch: fetchFn, calls };
}

const ME = "https://graph.facebook.com/v26.0/me?fields=id,name,category";
const PERMS = "https://graph.facebook.com/v26.0/me/permissions";
const ACCOUNTS = "https://graph.facebook.com/v26.0/me/accounts";
const ME_PAGE = "https://graph.facebook.com/v26.0/me?fields=id,name,category,picture";
const granted = (...names: string[]) => ({ data: names.map((permission) => ({ permission, status: "granted" })) });

test("tasks map to scopes as the native mapping did", () => {
  expect(mapTasksToScopes(["MESSAGING"])).toEqual(["pages_show_list", "pages_messaging"]);
  expect(mapTasksToScopes(["MANAGE"])).toEqual(["pages_show_list", "pages_manage_posts", "pages_manage_engagement"]);
  expect(mapTasksToScopes(["ADMINISTER"]).length).toBe(7);
  expect(mapTasksToScopes(["UNKNOWN", 5])).toEqual(["pages_show_list"]);
  expect(mapLegacyPermsToScopes(["EDIT_PROFILE"]).length).toBe(7);
  expect(mapLegacyPermsToScopes(["CREATE_CONTENT"])).toEqual(["pages_show_list"]);
});

test("only granted permissions count, and the intersection keeps the wanted order without repeats", () => {
  expect(parseAppPermissions({ data: [{ permission: "a", status: "granted" }, { permission: "b", status: "declined" }] })).toEqual(["a"]);
  expect(parseAppPermissions(null)).toEqual([]);
  expect(intersectScopes(["x", "a", "a", "z"], ["a", "x"])).toEqual(["x", "a"]);
});

test("Meta's error message is read and redacted", () => {
  expect(metaErrorMessage('{"error":{"message":"Invalid OAuth access token EAAsecret1."}}', ["EAAsecret1"])).toBe("Invalid OAuth access token [REDACTED].");
  expect(metaErrorMessage("<html>", [])).toBeNull();
});

test("verify accepts the Page's own token and keeps only scopes the app holds", async () => {
  const g = graph({
    [ME]: { body: { id: "123", name: "Shop", category: "Retail" } },
    [PERMS]: { body: granted("pages_show_list", "pages_messaging") },
  });
  const v = await verifyPageToken(g.fetch, { pageId: " 123 ", accessToken: " EAAtoken1 " });
  expect(v).toEqual({ id: "123", name: "Shop", scopes: ["pages_show_list", "pages_messaging"] });
  // The token is in the header, never in a URL, and no call may follow a redirect.
  for (const c of g.calls) {
    expect(c.auth).toBe("Bearer EAAtoken1");
    expect(c.url).not.toContain("EAAtoken1");
    expect(c.redirect).toBe("error");
  }
});

test("verify keeps the requested scopes when /me/permissions cannot be read", async () => {
  const g = graph({
    [ME]: { body: { id: "123", name: "Shop", category: "Retail" } },
    [PERMS]: { status: 500, body: "oops" },
  });
  const v = await verifyPageToken(g.fetch, { pageId: "123", accessToken: "EAAtoken1", grantedScopes: ["pages_messaging"] });
  expect(v.scopes).toEqual(["pages_messaging"]);
});

test("verify rejects another Page's token, a personal profile, and empty input", async () => {
  const other = graph({ [ME]: { body: { id: "999", name: "Other", category: "Retail" } } });
  await expect(verifyPageToken(other.fetch, { pageId: "123", accessToken: "EAAtoken1" })).rejects.toMatchObject({ code: "invalid_request" });
  const profile = graph({ [ME]: { body: { id: "123", name: "Person" } } });
  await expect(verifyPageToken(profile.fetch, { pageId: "123", accessToken: "EAAtoken1" })).rejects.toMatchObject({ code: "invalid_request" });
  const blank = graph({});
  await expect(verifyPageToken(blank.fetch, { pageId: "", accessToken: "EAAtoken1" })).rejects.toMatchObject({ code: "invalid_request" });
  await expect(verifyPageToken(blank.fetch, { pageId: "123", accessToken: "  " })).rejects.toMatchObject({ code: "invalid_request" });
  expect(blank.calls.length).toBe(0);
});

test("a Meta error body never leaks the token into either message", async () => {
  const g = graph({
    [ME]: { status: 400, body: { error: { message: "Invalid OAuth access token EAAtoken1 (access_token=EAAtoken1)" } } },
  });
  try {
    await verifyPageToken(g.fetch, { pageId: "123", accessToken: "EAAtoken1" });
    throw new Error("should have thrown");
  } catch (e) {
    const err = e as NetError;
    expect(err.code).toBe("invalid_request");
    expect(err.message).not.toContain("EAAtoken1");
    expect(err.userMessage).not.toContain("EAAtoken1");
    expect(err.userMessage).toContain("[REDACTED]");
  }
});

test("an error URL in a thrown fetch error is redacted", async () => {
  const boom: FetchFn = async (url) => {
    throw new Error(`failed ${url}?access_token=EAAtoken1`);
  };
  try {
    await verifyPageToken(boom, { pageId: "123", accessToken: "EAAtoken1" });
    throw new Error("should have thrown");
  } catch (e) {
    const err = e as NetError;
    expect(err.code).toBe("unavailable");
    expect(err.message).not.toContain("EAAtoken1");
  }
});

test("Meta 5xx is retried, not blamed on the person", async () => {
  const g = graph({ [ME]: { status: 503, body: "down" } });
  await expect(verifyPageToken(g.fetch, { pageId: "123", accessToken: "EAAtoken1" })).rejects.toMatchObject({ code: "unavailable" });
});

test("save runs the store only after Meta confirmed, with the confirmed scopes and name", async () => {
  const saved: SaveRequest[] = [];
  const store: FacebookAccountStore = { save: async (r) => void saved.push(r) };
  const g = graph({
    [ME]: { body: { id: "123", name: "Shop", category: "Retail" } },
    [PERMS]: { body: granted("pages_show_list") },
  });
  await saveFacebookAccount({ fetch: g.fetch, store }, { pageId: "123", pageName: "", accessToken: " EAAtoken1 ", grantedScopes: ["pages_show_list", "pages_messaging"] });
  expect(saved).toEqual([{ pageId: "123", pageName: "Shop", accessToken: "EAAtoken1", grantedScopes: ["pages_show_list"] }]);

  const bad = graph({ [ME]: { body: { id: "999", name: "x", category: "y" } } });
  await expect(saveFacebookAccount({ fetch: bad.fetch, store }, { pageId: "123", accessToken: "EAAtoken1" })).rejects.toMatchObject({ name: "NetError" });
  expect(saved.length).toBe(1);
});

test("discover lists the Pages with their scopes and warns the token was not exchanged", async () => {
  const g = graph({
    [PERMS]: { body: granted("pages_show_list", "pages_messaging") },
    [ACCOUNTS]: {
      body: {
        data: [
          { id: "1", name: "A", access_token: "PAGE_TOKEN_A", category: "Retail", tasks: ["MESSAGING"], picture: { data: { url: "https://img/a" } } },
          { id: "2", name: "B", access_token: "PAGE_TOKEN_B", perms: ["ADMINISTER"] },
          { id: "3", name: "no token" },
        ],
      },
    },
  });
  const r = await discoverPages({ fetch: g.fetch }, " EAAuser1 ");
  expect(r.notice).toBe(TOKEN_EXPIRY_WARNING);
  expect(r.pages.map((p) => p.id)).toEqual(["1", "2"]);
  expect(r.pages[0]).toEqual({ id: "1", name: "A", category: "Retail", avatarUrl: "https://img/a", accessToken: "PAGE_TOKEN_A", permissions: ["pages_show_list", "pages_messaging"] });
  expect(r.pages[1].permissions).toEqual(["pages_show_list", "pages_messaging"]);
  expect(r.pages[1].category).toBeNull();
});

test("a token exchanger's long-lived token is used and clears the warning; a failing one is ignored", async () => {
  const routes = { [PERMS]: { body: granted("pages_show_list") }, [ACCOUNTS]: { body: { data: [{ id: "1", name: "A", access_token: "PT" }] } } };
  const good: TokenExchanger = { exchange: async () => "EAAlong1" };
  const g1 = graph(routes);
  const r1 = await discoverPages({ fetch: g1.fetch, exchanger: good }, "EAAshort1");
  expect(r1.notice).toBeNull();
  expect(g1.calls.every((c) => c.auth === "Bearer EAAlong1")).toBe(true);

  const bad: TokenExchanger = { exchange: async () => { throw new Error("no secret"); } };
  const g2 = graph(routes);
  const r2 = await discoverPages({ fetch: g2.fetch, exchanger: bad }, "EAAshort1");
  expect(r2.notice).toBe(TOKEN_EXPIRY_WARNING);
  expect(g2.calls.every((c) => c.auth === "Bearer EAAshort1")).toBe(true);
});

test("next links are followed only on graph.facebook.com and lose access_token / client_secret", () => {
  expect(safeNextUrl("https://graph.facebook.com/v26.0/me/accounts?limit=100&after=XYZ&access_token=EAA&client_secret=S")).toBe(
    "https://graph.facebook.com/v26.0/me/accounts?limit=100&after=XYZ",
  );
  expect(safeNextUrl("https://graph.facebook.com/v26.0/me/accounts?access_token=EAA")).toBe("https://graph.facebook.com/v26.0/me/accounts");
  expect(safeNextUrl("https://evil.test/v26.0/me/accounts?after=1")).toBeNull();
  expect(safeNextUrl("http://graph.facebook.com/v26.0/me/accounts")).toBeNull();
  expect(safeNextUrl("https://graph.facebook.com.evil.test/x")).toBeNull();
});

test("discover follows paging up to 5 rounds and never sends the secret in the next URL", async () => {
  const next = "https://graph.facebook.com/v26.0/me/accounts?after=N&access_token=EAAuser1";
  const g = graph({
    [PERMS]: { body: granted("pages_show_list") },
    [ACCOUNTS]: { body: { data: [{ id: "1", name: "A", access_token: "PT" }], paging: { next } } },
  });
  const r = await discoverPages({ fetch: g.fetch }, "EAAuser1");
  const accountCalls = g.calls.filter((c) => c.url.startsWith(ACCOUNTS));
  expect(accountCalls.length).toBe(5);
  expect(accountCalls.slice(1).every((c) => c.url === "https://graph.facebook.com/v26.0/me/accounts?after=N")).toBe(true);
  expect(g.calls.every((c) => !c.url.includes("EAAuser1"))).toBe(true);
  expect(r.pages.length).toBe(5);
});

test("a next link to another host stops the paging", async () => {
  const g = graph({
    [PERMS]: { body: granted("pages_show_list") },
    [ACCOUNTS]: { body: { data: [{ id: "1", name: "A", access_token: "PT" }], paging: { next: "https://evil.test/steal?after=1" } } },
  });
  const r = await discoverPages({ fetch: g.fetch }, "EAAuser1");
  expect(g.calls.some((c) => c.url.includes("evil.test"))).toBe(false);
  expect(r.pages.length).toBe(1);
});

test("with no listed Pages, a Page token is read through /me; a personal profile is not accepted", async () => {
  const empty = { [PERMS]: { body: granted("pages_show_list") }, [ACCOUNTS]: { body: { data: [] } } };
  const asPage = graph({ ...empty, [ME_PAGE]: { body: { id: "7", name: "Direct", category: "Cafe", picture: { data: { url: "https://img/7" } } } } });
  const r = await discoverPages({ fetch: asPage.fetch }, "EAApage1");
  expect(r.pages).toEqual([{ id: "7", name: "Direct", category: "Cafe", avatarUrl: "https://img/7", accessToken: "EAApage1", permissions: ["pages_show_list"] }]);

  const asUser = graph({ ...empty, [ME_PAGE]: { body: { id: "8", name: "Person" } } });
  await expect(discoverPages({ fetch: asUser.fetch }, "EAAuser1")).rejects.toMatchObject({ code: "invalid_request" });
});

test("discover errors carry no token: a Meta error body and an empty input", async () => {
  const g = graph({
    [PERMS]: { body: granted("pages_show_list") },
    [ACCOUNTS]: { status: 400, body: { error: { message: "Error validating access token EAAuser1" } } },
  });
  try {
    await discoverPages({ fetch: g.fetch }, "EAAuser1");
    throw new Error("should have thrown");
  } catch (e) {
    const err = e as NetError;
    expect(err.code).toBe("invalid_request");
    expect(err.message).not.toContain("EAAuser1");
    expect(err.userMessage).not.toContain("EAAuser1");
  }
  await expect(discoverPages({ fetch: g.fetch }, "   ")).rejects.toMatchObject({ code: "invalid_request" });
});

test("N4: Meta's throttling and transient 400s are retried, a bad token is still the person's", async () => {
  for (const error of [
    { message: "Application request limit reached", code: 4 },
    { message: "User request limit reached", code: 17 },
    { message: "Calls to this api have exceeded the rate limit", code: 613 },
    { message: "An unknown error occurred", code: 1 },
    { message: "Service temporarily unavailable", code: 2 },
    { message: "Something odd", code: 999, is_transient: true },
  ]) {
    const g = graph({ [ME]: { status: 400, body: { error } } });
    await expect(verifyPageToken(g.fetch, { pageId: "123", accessToken: "EAAtoken1" })).rejects.toMatchObject({ code: "unavailable" });
  }
  const bad = graph({ [ME]: { status: 400, body: { error: { message: "Error validating access token", code: 190 } } } });
  await expect(verifyPageToken(bad.fetch, { pageId: "123", accessToken: "EAAtoken1" })).rejects.toMatchObject({ code: "invalid_request" });
  expect(metaErrorIsRetryable("not json")).toBe(false);
  expect(metaErrorIsRetryable(JSON.stringify({ error: { code: 190 } }))).toBe(false);
  expect(metaErrorIsRetryable(JSON.stringify({ error: { code: 17 } }))).toBe(true);
});
