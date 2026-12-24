import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { RuntimeFault, type EnrichEmailPayload } from './protocol';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_SITE_DEADLINE_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SUBPAGES = 4;
const ENRICHMENT_USER_AGENT = 'RustSaleBot/1.0';

const ASSET_TLDS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'avif',
  'ico',
  'bmp',
  'css',
  'js',
  'map',
  'json',
  'xml',
  'woff',
  'woff2',
  'ttf',
  'eot',
]);

const PLACEHOLDER_OR_TRACKING_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'example.test',
  'domain.com',
  'email.com',
  'yoursite.com',
  'yourdomain.com',
  'sentry.io',
  'sentry.wixpress.com',
  'wixpress.com',
  'w3.org',
  'schema.org',
  'googleapis.com',
  'gstatic.com',
  'google.com',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'tiktok.com',
  'cloudflare.com',
]);

const AUTOMATED_LOCAL_PARTS = new Set([
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
  'bounce',
  'bounces',
  'notifications',
  'notification',
  'alerts',
  'alert',
  'automated',
  'auto-reply',
  'autoreply',
  'daemon',
]);

const CONTACT_LINK_HINTS = [
  'contact',
  'lien-he',
  'lienhe',
  'about',
  'gioi-thieu',
  'gioithieu',
  'support',
  'ho-tro',
  'hotro',
  'impressum',
  'info',
];

export interface EnrichEmailResult {
  status: 'found' | 'not_found';
  email: string | null;
  finalUrl: string;
}

export interface DnsLookupFn {
  (hostname: string): Promise<string[]>;
}

export interface FetchFn {
  (input: string, init: RequestInit): Promise<Response>;
}

function defaultDnsLookup(hostname: string): Promise<string[]> {
  return lookup(hostname, { all: true, verbatim: true }).then((records) =>
    records.map((r) => r.address),
  );
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => {
    if (!/^\d{1,3}$/.test(p)) return Number.NaN;
    return Number.parseInt(p, 10);
  });
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isDisallowedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  const zoneIdx = raw.indexOf('%');
  const clean = (zoneIdx === -1 ? raw : raw.slice(0, zoneIdx)).toLowerCase();

  // Handle dotted-quad IPv4 suffix (e.g., ::ffff:127.0.0.1)
  let normalized = clean;
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(clean.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups = full.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN));
  if (groups.some((n) => Number.isNaN(n))) return null;
  return groups;
}

export function isDisallowedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const kind = isIP(ip);
  if (kind === 4) return isDisallowedIpv4(ip);
  if (kind === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return true;
    const isAllZero = g.every((v) => v === 0);
    if (isAllZero) return true; // ::
    const isLoopback = g.slice(0, 7).every((v) => v === 0) && g[7] === 1;
    if (isLoopback) return true; // ::1
    // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
    if (g.slice(0, 5).every((v) => v === 0) && (g[5] === 0xffff || g[5] === 0)) {
      const ipv4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
      return isDisallowedIpv4(ipv4);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 docs
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
    if (g[0] === 0x2002) return true; // 2002::/16 6to4, the embedded IPv4 can be private
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const ipv4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
      return isDisallowedIpv4(ipv4); // NAT64 64:ff9b::/96
    }
    return false;
  }
  return true;
}

export function registrableSite(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) return host;
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join('.');
  const commonMultiTlds = new Set(['com.vn', 'net.vn', 'org.vn', 'edu.vn', 'gov.vn', 'co.uk', 'com.au', 'co.jp', 'com.sg']);
  if (commonMultiTlds.has(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

function validateEnrichmentUrl(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RuntimeFault('invalid_input', `invalid enrichment URL: ${raw}`, false);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new RuntimeFault('invalid_input', 'enrichment URL must use http or https', false);
  }
  if (url.username || url.password) {
    throw new RuntimeFault('invalid_input', 'enrichment URL must not contain credentials', false);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new RuntimeFault('invalid_input', 'enrichment URL omitted hostname', false);
  }
  if (!allowPrivate) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      throw new RuntimeFault('invalid_input', `enrichment destination is not public: ${host}`, false);
    }
    if (isIP(host) !== 0 && isDisallowedIp(host)) {
      throw new RuntimeFault('invalid_input', `enrichment destination is not public: ${host}`, false);
    }
  }
  return url;
}

// Returns the checked addresses of the destination. The caller must connect to one of them and never resolve the
// name again: a second lookup can answer with a private address (DNS rebinding, RS #655).
async function resolveSafeDestination(
  url: URL,
  dnsLookup: DnsLookupFn,
): Promise<string[]> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) {
    if (isDisallowedIp(host)) {
      throw new RuntimeFault('invalid_input', `enrichment destination is not public: ${host}`, false);
    }
    return [host];
  }
  let addresses: string[];
  try {
    addresses = await dnsLookup(host);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new RuntimeFault('transient_network', `failed to resolve enrichment host ${host}: ${msg}`, true);
  }
  if (addresses.length === 0) {
    throw new RuntimeFault('transient_network', `enrichment DNS lookup returned no addresses for ${host}`, true);
  }
  for (const addr of addresses) {
    if (isDisallowedIp(addr)) {
      throw new RuntimeFault('invalid_input', `enrichment destination is not public: ${addr}`, false);
    }
  }
  return addresses;
}

export type PinnedRequestInit = RequestInit & { tls?: { serverName?: string; ca?: string } };

// Rewrites a request so the connection goes to `address` while Host, SNI and certificate verification keep using
// the original name. keepalive is off so a pooled connection is never reused for another name on the same address.
// HTTP_PROXY / HTTPS_PROXY are honoured (RS #668): the proxy is then asked for the pinned address, never for the
// name. The user's proxy is trusted to follow the request target (RFC 9112 3.2.2); one that routes by Host or SNI
// resolves the name itself. A NO_PROXY entry written as a host name does not match the pinned address.
export function pinToAddress(url: URL, address: string, init: PinnedRequestInit): { url: string; init: PinnedRequestInit } {
  const pinned = new URL(url.toString());
  pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
  // The URL setter ignores a value it cannot parse, which would leave the name in place.
  if (isIP(pinned.hostname.replace(/^\[|\]$/g, '')) === 0) {
    throw new RuntimeFault('invalid_input', `cannot connect to resolved address: ${address}`, false);
  }
  const name = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return {
    url: pinned.toString(),
    init: {
      ...init,
      keepalive: false,
      headers: { ...(init.headers as Record<string, string> | undefined), host: url.host },
      ...(url.protocol === 'https:' && isIP(name) === 0 ? { tls: { ...init.tls, serverName: name } } : {}),
    },
  };
}

export function normalizeEmail(raw: string): string | null {
  const value = raw
    .trim()
    .replace(/^[<>()[\]{}"',;:]+|[<>()[\]{}"',;:]+$/g, '')
    .toLowerCase();
  if (!value || value.length > 254 || !/^[\x20-\x7e]+$/.test(value)) return null;
  const parts = value.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (
    !local ||
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !/^[a-z0-9.!#$%&'*+\-=?^_`{|}~]+$/.test(local)
  ) {
    return null;
  }
  const labels = domain.split('.');
  if (
    labels.length < 2 ||
    labels.some(
      (label) =>
        !label ||
        label.length > 63 ||
        label.startsWith('-') ||
        label.endsWith('-') ||
        !/^[a-z0-9-]+$/.test(label),
    )
  ) {
    return null;
  }
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || !/^[a-z]+$/.test(tld)) return null;
  if (ASSET_TLDS.has(tld)) return null;
  if (
    PLACEHOLDER_OR_TRACKING_DOMAINS.has(domain) ||
    Array.from(PLACEHOLDER_OR_TRACKING_DOMAINS).some((d) => domain.endsWith(`.${d}`))
  ) {
    return null;
  }
  if (AUTOMATED_LOCAL_PARTS.has(local)) return null;
  return value;
}

export function extractPrimaryEmail(html: string): string | null {
  // 1. Prefer explicit mailto: anchors
  const mailtoRe = /href\s*=\s*["']\s*mailto:([^"'?#]+)[^"']*["']/gi;
  for (const match of html.matchAll(mailtoRe)) {
    const raw = (match[1] ?? '').split(/[,;]/)[0] ?? '';
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {}
    const email = normalizeEmail(decoded);
    if (email) return email;
  }

  // 2. Scan visible text (strip script/style/noscript/template/comments/tags)
  const visible = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#64;|&#x40;/gi, '@');

  const emailRe = /[a-zA-Z0-9.!#$%&'*+\-=?^_`{|}~]{1,64}@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+/g;
  for (const match of visible.matchAll(emailRe)) {
    const email = normalizeEmail(match[0]);
    if (email) return email;
  }
  return null;
}

function discoverRelevantLinks(baseUrl: URL, html: string, limit: number): URL[] {
  const site = registrableSite(baseUrl);
  const seen = new Set<string>([baseUrl.toString()]);
  const scored: Array<{ url: URL; score: number }> = [];

  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorRe)) {
    const href = (match[1] ?? '').trim();
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) {
      continue;
    }
    let resolved: URL;
    try {
      resolved = new URL(href, baseUrl);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(resolved.protocol)) continue;
    resolved.hash = '';
    if (registrableSite(resolved) !== site) continue;
    const key = resolved.toString();
    if (seen.has(key)) continue;

    const hay = `${resolved.pathname} ${match[2] ?? ''}`.toLowerCase();
    let score = 0;
    for (const hint of CONTACT_LINK_HINTS) {
      if (hay.includes(hint)) score += 1;
    }
    if (score > 0) {
      seen.add(key);
      scored.push({ url: resolved, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.url);
}

interface RobotsRule {
  allow: boolean;
  path: string;
}

function parseRobotsTxt(content: string): RobotsRule[] {
  let applies = false;
  const rules: RobotsRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = (rawLine.split('#')[0] ?? '').trim();
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'user-agent') {
      applies = value === '*';
    } else if (applies && name === 'allow' && value) {
      rules.push({ allow: true, path: value });
    } else if (applies && name === 'disallow' && value) {
      rules.push({ allow: false, path: value });
    }
  }
  return rules;
}

function robotsAllows(rules: RobotsRule[], url: URL): boolean {
  const path = url.pathname || '/';
  let best: RobotsRule | null = null;
  for (const rule of rules) {
    if (!path.startsWith(rule.path)) continue;
    if (
      !best ||
      rule.path.length > best.path.length ||
      (rule.path.length === best.path.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

// getaddrinfo takes no signal and no timeout, so the lookup is raced: a late answer is ignored.
function resolveWithin(url: URL, dnsLookup: DnsLookupFn, limitMs: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new RuntimeFault('transient_network', `enrichment DNS lookup timed out for ${url.hostname}`, true));
    }, limitMs);
    resolveSafeDestination(url, dnsLookup)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

// `aborted` rejects when the request is aborted: a stalled body must not outlive the deadline.
async function readBodyCapped(response: Response, maxBytes: number, aborted: Promise<never>): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new RuntimeFault(
        'invalid_response',
        `enrichment response exceeded the ${maxBytes} byte body limit`,
        false,
      );
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await Promise.race([response.text(), aborted]);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new RuntimeFault(
        'invalid_response',
        `enrichment response exceeded the ${maxBytes} byte body limit`,
        false,
      );
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new RuntimeFault(
            'invalid_response',
            `enrichment response exceeded the ${maxBytes} byte body limit`,
            false,
          );
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function safeFetch(
  initialUrl: URL,
  kind: 'html' | 'robots',
  opts: {
    allowPrivate: boolean;
    timeoutMs: number;
    deadlineAt: number;
    maxRedirects: number;
    maxBodyBytes: number;
    dnsLookup: DnsLookupFn;
    fetchFn: FetchFn;
  },
): Promise<{ finalUrl: URL; status: number; body: string }> {
  const initialSite = registrableSite(initialUrl);
  let currentUrl = initialUrl;
  let redirects = 0;

  while (true) {
    validateEnrichmentUrl(currentUrl.toString(), opts.allowPrivate);
    if (registrableSite(currentUrl) !== initialSite) {
      throw new RuntimeFault(
        'invalid_input',
        'enrichment redirect left the original registrable domain',
        false,
      );
    }
    // Every hop is resolved, checked and pinned again. null = test mode, which connects by name.
    // The request limit starts here: what the lookup uses is taken off the request.
    const lookupStarted = Date.now();
    const addresses: (string | null)[] = opts.allowPrivate
      ? [null]
      : await resolveWithin(
          currentUrl,
          opts.dnsLookup,
          Math.max(0, Math.min(opts.timeoutMs, opts.deadlineAt - lookupStarted)),
        );
    const requestMs = Math.max(0, opts.timeoutMs - (Date.now() - lookupStarted));

    let response: Response | null = null;
    // The timer and abort signal of the request that answered. They cover its body too.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let aborted: Promise<never> | undefined;
    let failure = '';
    for (const address of addresses) {
      const remainingMs = opts.deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new RuntimeFault(
          'transient_network',
          `enrichment of ${initialUrl.hostname} exceeded site deadline`,
          true,
        );
      }
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), Math.min(requestMs, remainingMs));
      aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('request timed out')), { once: true });
      });
      aborted.catch(() => {});
      const init: PinnedRequestInit = {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': ENRICHMENT_USER_AGENT,
          accept: kind === 'robots' ? 'text/plain,*/*;q=0.5' : 'text/html,text/plain;q=0.9',
        },
      };
      const target = address === null ? { url: currentUrl.toString(), init } : pinToAddress(currentUrl, address, init);
      try {
        response = await opts.fetchFn(target.url, target.init);
        break;
      } catch (error) {
        // Try the next checked address, for example when the first is IPv6 and there is no IPv6 route.
        failure = error instanceof Error ? error.message : String(error);
        clearTimeout(timer);
      }
    }
    if (!response || !aborted) {
      throw new RuntimeFault('transient_network', `enrichment request failed: ${failure}`, true);
    }

    try {
      if (response.status >= 300 && response.status < 400) {
        if (redirects >= opts.maxRedirects) {
          throw new RuntimeFault('invalid_response', 'enrichment redirect limit exceeded', false);
        }
        const location = response.headers.get('location');
        if (!location) {
          throw new RuntimeFault('invalid_response', 'enrichment redirect omitted Location header', false);
        }
        try {
          currentUrl = new URL(location, currentUrl);
        } catch {
          throw new RuntimeFault('invalid_response', `invalid enrichment redirect URL: ${location}`, false);
        }
        redirects += 1;
        continue;
      }

      if (kind === 'robots' && response.status >= 400 && response.status < 500 && response.status !== 429) {
        return { finalUrl: currentUrl, status: response.status, body: '' };
      }

      if (response.status < 200 || response.status >= 300) {
        const retryable = response.status === 429 || response.status >= 500;
        throw new RuntimeFault(
          retryable ? 'transient_network' : 'invalid_response',
          `enrichment HTTP status ${response.status}`,
          retryable,
        );
      }

      if (kind === 'html') {
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (contentType && !contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('application/xhtml')) {
          throw new RuntimeFault('invalid_response', `enrichment unsupported content-type: ${contentType}`, false);
        }
      }

      let body: string;
      try {
        body = await readBodyCapped(response, opts.maxBodyBytes, aborted);
      } catch (error) {
        if (error instanceof RuntimeFault) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new RuntimeFault('transient_network', `enrichment response body failed: ${reason}`, true);
      }
      return { finalUrl: currentUrl, status: response.status, body };
    } finally {
      clearTimeout(timer);
      // Drop a body nobody will read (redirect, error status); a no-op once it has been read.
      response.body?.cancel().catch(() => {});
    }
  }
}

export async function enrichEmailFromWebsite(
  payload: EnrichEmailPayload,
  deps: { dnsLookup?: DnsLookupFn; fetchFn?: FetchFn } = {},
): Promise<EnrichEmailResult> {
  if (!payload?.url || typeof payload.url !== 'string') {
    throw new RuntimeFault('invalid_input', 'url is required for enrich_email', false);
  }
  const allowPrivate =
    payload.allowPrivateForTest === true && process.env.RUSTSALE_ALLOW_PRIVATE_ENRICH_TEST === '1';
  const homepage = validateEnrichmentUrl(payload.url, allowPrivate);
  const timeoutMs = Math.max(500, Math.min(payload.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 30_000));
  const siteDeadlineMs = Math.max(
    timeoutMs,
    Math.min(payload.siteDeadlineMs ?? DEFAULT_SITE_DEADLINE_MS, 60_000),
  );
  const maxRedirects = Math.max(0, Math.min(payload.maxRedirects ?? DEFAULT_MAX_REDIRECTS, 5));
  const maxBodyBytes = Math.max(
    1024,
    Math.min(payload.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
  );

  const opts = {
    allowPrivate,
    timeoutMs,
    deadlineAt: Date.now() + siteDeadlineMs,
    maxRedirects,
    maxBodyBytes,
    dnsLookup: deps.dnsLookup ?? defaultDnsLookup,
    fetchFn: deps.fetchFn ?? ((input, init) => fetch(input, init)),
  };

  // 1. Check robots.txt
  const robotsUrl = new URL('/robots.txt', homepage);
  const robotsResp = await safeFetch(robotsUrl, 'robots', opts);
  const robotsRules = robotsResp.status >= 200 && robotsResp.status < 300 ? parseRobotsTxt(robotsResp.body) : [];
  if (!robotsAllows(robotsRules, homepage)) {
    return { status: 'not_found', email: null, finalUrl: homepage.toString() };
  }

  // 2. Fetch homepage
  const homeResp = await safeFetch(homepage, 'html', opts);
  const homeEmail = extractPrimaryEmail(homeResp.body);
  if (homeEmail) {
    return { status: 'found', email: homeEmail, finalUrl: homeResp.finalUrl.toString() };
  }

  // 3. Probe up to 4 contact/about subpages on the same site
  const links = discoverRelevantLinks(homeResp.finalUrl, homeResp.body, MAX_SUBPAGES);
  let retryableFailure: RuntimeFault | null = null;

  for (const link of links) {
    if (!robotsAllows(robotsRules, link)) continue;
    try {
      const subResp = await safeFetch(link, 'html', opts);
      const email = extractPrimaryEmail(subResp.body);
      if (email) {
        return { status: 'found', email, finalUrl: subResp.finalUrl.toString() };
      }
    } catch (error) {
      if (error instanceof RuntimeFault && error.retryable) {
        retryableFailure = error;
      }
    }
  }

  if (retryableFailure) {
    throw retryableFailure;
  }
  return { status: 'not_found', email: null, finalUrl: homeResp.finalUrl.toString() };
}
