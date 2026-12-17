// RS #420 live smoke (NOT a *.test.ts: run by hand, needs real internet, no QR scan, no account).
//   bun rul-core/zalo/tests/live_smoke_rs420.ts <path-to-rustsale-zalo-worker> <scratch-dir>
// The REAL Rul worker binary talks to a loopback relay (--zalo-base-url). The relay forwards the
// requests that matter to the REAL hosts over TLS and returns the real answer untouched:
//   run "A": /account/checksession -> https://id.zalo.me ; /api/login/getLoginInfo -> https://wpa.chat.zalo.me
//   run "B": /api/login/getServerInfo -> https://wpa.chat.zalo.me (getLoginInfo answered by a local mock)
// QR generate/scan/confirm are local mocks (the live QR generate is covered by RS #418). The relay logs only
// names/status/sizes, never a cookie or key value.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const bin = process.argv[2]!;
const scratch = process.argv[3]!;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function deriveKey(zcid: string, ext: string): Buffer {
  const md5 = crypto.createHash("md5").update(ext).digest("hex").toUpperCase();
  const em = [...md5].filter((_, i) => i % 2 === 0);
  const ez = [...zcid].filter((_, i) => i % 2 === 0);
  const oz = [...zcid].filter((_, i) => i % 2 === 1).reverse();
  return Buffer.from(em.slice(0, 8).join("") + ez.slice(0, 12).join("") + oz.slice(0, 12).join(""), "utf8");
}
function enc(key: Buffer, s: string) {
  const c = crypto.createCipheriv("aes-256-cbc", key, Buffer.alloc(16, 0));
  return Buffer.concat([c.update(Buffer.from(s, "utf8")), c.final()]).toString("base64");
}
async function relayTo(host: string, u: URL, req: Request) {
  const r = await fetch(`https://${host}${u.pathname}${u.search}`, {
    method: req.method,
    redirect: "manual",
    headers: { "user-agent": req.headers.get("user-agent") ?? "", accept: "*/*", origin: "https://id.zalo.me", referer: "https://id.zalo.me/" },
    body: req.method === "POST" ? await req.text() : undefined,
  });
  const body = new Uint8Array(await r.arrayBuffer());
  return { r, body };
}

type Rec = Record<string, unknown>;
async function run(mode: "A" | "B") {
  const rec: Rec = { mode };
  const tmp = path.join(scratch, `live-${mode}`);
  fs.mkdirSync(tmp, { recursive: true });
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      if (p === "/account" || p === "/") return new Response('<script src="main.645.js"></script>', { headers: { "content-type": "text/html" } });
      if (p.includes("verify-client")) return Response.json({ error_code: 0, data: { verified: true } });
      if (p.includes("generate")) return Response.json({ error_code: 0, data: { code: "QR_LIVE", image: `data:image/png;base64,${PNG}`, token: "t" } });
      if (p.includes("waiting-scan")) return Response.json({ error_code: 0, data: { avatar: "https://av.test/x.png", display_name: "Live Smoke" } });
      if (p.includes("waiting-confirm")) return Response.json({ error_code: 0, data: { confirmed: true } });
      if (p === "/index.html") return new Response("ok");
      if (p.includes("checksession")) {
        if (mode === "A") {
          const { r, body } = await relayTo("id.zalo.me", u, req);
          const sc = r.headers.getSetCookie();
          rec.checksession = {
            host: "id.zalo.me",
            status: r.status,
            setCookies: sc.map((c) => ({ name: c.split("=")[0], attrs: c.split(";").slice(1).map((a) => a.trim().split("=")[0]!.toLowerCase()) })),
            hasZlogtypeExpired: sc.some((c) => /^zlogtype=EXPIRED/i.test(c)),
          };
          const h = new Headers({ location: "/index.html" });
          // keep Zalo's cookies exactly (name/value/Expires/Max-Age/Path) but pin the Domain to the loopback host so
          // that the jar stores them for it (real Domain=.zalo.me can never match 127.0.0.1).
          for (const c of sc) h.append("set-cookie", c.replace(/;\s*domain=[^;]*/i, "") + "; Domain=127.0.0.1");
          return new Response(null, { status: 302, headers: h });
        }
        return new Response(null, { status: 302, headers: { location: "/index.html", "set-cookie": "zpw_sek=LOCALMOCK; Path=/; Domain=127.0.0.1" } });
      }
      if (p.includes("getLoginInfo")) {
        const ck = req.headers.get("cookie") ?? "";
        rec.getLoginInfoCookieNames = ck.split("; ").filter(Boolean).map((c) => c.split("=")[0]);
        if (mode === "A") {
          const { r, body } = await relayTo("wpa.chat.zalo.me", u, req);
          rec.getLoginInfo = { host: "wpa.chat.zalo.me", status: r.status, bytes: body.length };
          return new Response(body, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } });
        }
        const key = deriveKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
        const payload = { uid: "1", zpw_enk: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"), zpw_ws: ["ws://127.0.0.1:1/x"], zpw_service_map_v3: {} };
        return Response.json({ error_code: 0, data: enc(key, JSON.stringify({ error_code: 0, error_message: "OK", data: payload })) });
      }
      if (p.includes("getServerInfo")) {
        const { r, body } = await relayTo("wpa.chat.zalo.me", u, req);
        let ec: unknown = null;
        try {
          ec = JSON.parse(new TextDecoder().decode(body)).error_code;
        } catch {}
        rec.getServerInfo = {
          host: "wpa.chat.zalo.me",
          status: r.status,
          bytes: body.length,
          error_code: ec,
          queryKeys: [...u.searchParams.keys()],
          sentZpwVerOrType: u.searchParams.has("zpw_ver") || u.searchParams.has("zpw_type"),
        };
        return new Response(body, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } });
      }
      return Response.json({ error_code: 0, data: {} });
    },
  });
  const proc = Bun.spawn([bin, "--stdio", "--data-dir", tmp, "--zalo-base-url", `http://127.0.0.1:${srv.port}`], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const lines: any[] = [];
  (async () => {
    let buf = "";
    for await (const ch of proc.stdout) {
      buf += new TextDecoder().decode(ch);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          lines.push(JSON.parse(l));
        } catch {}
      }
    }
  })();
  proc.stdin.write(JSON.stringify({ id: 1, op: "zalo.startQrLogin", args: {} }) + "\n");
  proc.stdin.flush();
  const t0 = Date.now();
  while (Date.now() - t0 < 60000 && !lines.some((m) => m.id === 1)) await Bun.sleep(100);
  const ev = lines.find((m) => m.event === "zalo-qr-error" || m.event === "zalo-qr-success");
  rec.workerEvent = ev ? { event: ev.event, message: ev.data?.message } : null;
  rec.workerResponse = lines.find((m) => m.id === 1) ?? null;
  proc.stdin.end();
  await proc.exited;
  srv.stop(true);
  return rec;
}

const out = [];
for (const m of ["A", "B"] as const) out.push(await run(m));
console.log(JSON.stringify(out, null, 2));
