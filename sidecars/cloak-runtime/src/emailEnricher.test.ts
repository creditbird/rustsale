// RS #655: the address that passed the SSRF check is the one the connection uses (DNS rebinding).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrichEmailFromWebsite, pinToAddress, type FetchFn } from './emailEnricher';

const PUBLIC_IP = '93.184.216.34';
const hostOf = (init: RequestInit) => (init.headers as Record<string, string>).host;
const page = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });

function recorder(reply: (url: URL, host: string) => Response) {
  const calls: { url: URL; host: string; serverName: string | undefined; keepalive: boolean | undefined }[] = [];
  const fetchFn: FetchFn = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, host: hostOf(init), serverName: (init as { tls?: { serverName?: string } }).tls?.serverName, keepalive: init.keepalive });
    return reply(url, hostOf(init));
  };
  return { calls, fetchFn };
}

describe('enrich_email pins the checked address', () => {
  test('connects to the checked address and keeps the name in Host and SNI', async () => {
    const { calls, fetchFn } = recorder((url) =>
      url.pathname === '/robots.txt' ? new Response('', { status: 404 }) : page('<a href="mailto:info@vantai.vn">m</a>'),
    );
    const result = await enrichEmailFromWebsite({ url: 'https://vantai.vn/' }, { dnsLookup: async () => [PUBLIC_IP], fetchFn });
    expect(result).toEqual({ status: 'found', email: 'info@vantai.vn', finalUrl: 'https://vantai.vn/' });
    expect(calls.map((c) => [c.url.hostname, c.host, c.serverName, c.keepalive])).toEqual([
      [PUBLIC_IP, 'vantai.vn', 'vantai.vn', false],
      [PUBLIC_IP, 'vantai.vn', 'vantai.vn', false],
    ]);
  });

  for (const privateIp of ['127.0.0.1', '10.0.0.7', '169.254.169.254', '::1', 'fd00::1']) {
    test(`a later lookup answering ${privateIp} is never connected to`, async () => {
      const answers = [[PUBLIC_IP], [privateIp]];
      const { calls, fetchFn } = recorder(() => new Response('', { status: 404 }));
      await expect(
        enrichEmailFromWebsite({ url: 'https://rebind.company.vn/' }, { dnsLookup: async () => answers.shift() ?? [privateIp], fetchFn }),
      ).rejects.toMatchObject({ kind: 'invalid_input', retryable: false });
      expect(calls.map((c) => c.url.hostname)).toEqual([PUBLIC_IP]);
    });
  }

  test('each redirect hop is checked and pinned again', async () => {
    const lookups: string[] = [];
    const dns: Record<string, string> = { 'vantai.vn': PUBLIC_IP, 'www.vantai.vn': '93.184.216.35', 'in.vantai.vn': '192.168.1.5' };
    const { calls, fetchFn } = recorder((url, host) => {
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      const location = host === 'vantai.vn' ? 'https://www.vantai.vn/' : 'https://in.vantai.vn/';
      return new Response(null, { status: 302, headers: { location } });
    });
    await expect(
      enrichEmailFromWebsite(
        { url: 'https://vantai.vn/' },
        { dnsLookup: async (name) => (lookups.push(name), [dns[name]!]), fetchFn },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_input' });
    expect(lookups).toEqual(['vantai.vn', 'vantai.vn', 'www.vantai.vn', 'in.vantai.vn']);
    expect(calls.map((c) => [c.url.hostname, c.host])).toEqual([
      [PUBLIC_IP, 'vantai.vn'],
      [PUBLIC_IP, 'vantai.vn'],
      ['93.184.216.35', 'www.vantai.vn'],
    ]);
  });

  test('falls through to the next checked address when one cannot be reached', async () => {
    const tried: string[] = [];
    const fetchFn: FetchFn = async (input) => {
      const url = new URL(input);
      tried.push(url.hostname);
      if (url.hostname.startsWith('[')) throw new Error('ENETUNREACH');
      return url.pathname === '/robots.txt' ? new Response('', { status: 404 }) : page('nothing here');
    };
    const result = await enrichEmailFromWebsite(
      { url: 'http://vantai.vn/' },
      { dnsLookup: async () => ['2606:2800:220:1:248:1893:25c8:1946', PUBLIC_IP], fetchFn },
    );
    expect(result.status).toBe('not_found');
    expect(tried).toEqual(['[2606:2800:220:1:248:1893:25c8:1946]', PUBLIC_IP, '[2606:2800:220:1:248:1893:25c8:1946]', PUBLIC_IP]);
  });
});

// The real fetch of this runtime, against a local TLS server: the pinned request must still verify the certificate
// against the site name. The key is generated per run, so nothing secret is committed.
describe('pinned HTTPS keeps certificate verification', () => {
  let dir = '';
  let cert = '';
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'rsale-pin-'));
    const made = Bun.spawnSync([
      'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=site.test',
      '-addext', 'subjectAltName=DNS:site.test', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ]);
    if (!made.success) throw new Error(made.stderr.toString());
    cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert, key: readFileSync(join(dir, 'key.pem'), 'utf8') },
      fetch: (request) => new Response(`host=${request.headers.get('host')}`),
    });
  });

  afterAll(() => {
    server?.stop(true);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const send = (name: string, trust = true) => {
    const target = pinToAddress(new URL(`https://${name}:${server.port}/`), '127.0.0.1', trust ? { tls: { ca: cert } } : {});
    return fetch(target.url, target.init).then((response) => response.text());
  };

  test('accepts the certificate of the requested name and sends it as Host', async () => {
    expect(await send('site.test')).toBe(`host=site.test:${server.port}`);
  });

  test('refuses a certificate for another name, also right after a good request', async () => {
    await send('site.test');
    await expect(send('other.test')).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  });

  test('refuses an untrusted certificate', async () => {
    await expect(send('site.test', false)).rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  });
});
