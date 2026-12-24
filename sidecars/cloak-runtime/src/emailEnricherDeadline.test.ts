// RS #655 follow-up: the site deadline also covers the response body, and the remaining special IPv6 ranges are refused.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { enrichEmailFromWebsite, isDisallowedIp } from './emailEnricher';

// Real fetch against a raw local server that sends the headers and one chunk, then never finishes the body.
describe('a stalled body ends at the deadline', () => {
  let server: Server;
  let port = 0;
  let mode = '';
  let previous: string | undefined;
  const sockets = new Set<Socket>();

  const head = (status: string, extra: string) => `HTTP/1.1 ${status}\r\n${extra}\r\nconnection: close\r\n\r\n`;
  const full = (status: string, extra: string, body = '') => head(status, `${extra}\r\ncontent-length: ${body.length}`) + body;
  const stalled = head('200 OK', 'content-type: text/html\r\ntransfer-encoding: chunked') + '3\r\n<p>\r\n';

  const reply = (socket: Socket, path: string) => {
    if (path === '/robots.txt') {
      if (mode === 'robots') return socket.write(stalled);
      return socket.end(full('404 Not Found', 'content-type: text/plain'));
    }
    if (mode === 'redirect' && path === '/') return socket.end(full('302 Found', 'location: /slow'));
    if (mode === 'subpage' && path === '/') {
      return socket.end(full('200 OK', 'content-type: text/html', '<a href="/contact">contact</a>'));
    }
    return socket.write(stalled);
  };

  beforeAll(async () => {
    previous = process.env.RUSTSALE_ALLOW_PRIVATE_ENRICH_TEST;
    process.env.RUSTSALE_ALLOW_PRIVATE_ENRICH_TEST = '1';
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', (data) => reply(socket, data.toString().split(' ')[1] ?? '/'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
    if (previous === undefined) delete process.env.RUSTSALE_ALLOW_PRIVATE_ENRICH_TEST;
    else process.env.RUSTSALE_ALLOW_PRIVATE_ENRICH_TEST = previous;
  });

  for (const stall of ['homepage', 'robots', 'redirect', 'subpage']) {
    test(
      `stalled ${stall}`,
      async () => {
        mode = stall;
        const started = Date.now();
        // The outer race keeps a hung request from hanging the whole run.
        const run = enrichEmailFromWebsite({
          url: `http://127.0.0.1:${port}/`,
          allowPrivateForTest: true,
          timeoutMs: 500,
          siteDeadlineMs: 1000,
        });
        const guard = new Promise((_, reject) => setTimeout(() => reject(new Error('still waiting')), 3000));
        await expect(Promise.race([run, guard])).rejects.toMatchObject({ kind: 'transient_network', retryable: true });
        expect(Date.now() - started).toBeLessThan(2500);
      },
      5000,
    );
  }
});

describe('special IPv6 ranges are not public', () => {
  for (const ip of [
    '64:ff9b:1::1',
    '64:ff9b:1:ffff:ffff:ffff:ffff:ffff',
    '2002::1',
    '2002:7f00:1::',
    '2002:ffff:ffff::1',
    'fec0::1',
    'feff:ffff::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:192.168.1.1',
    '::ffff:a9fe:a9fe',
    '[::ffff:7f00:1]',
  ]) {
    test(`refuses ${ip}`, () => expect(isDisallowedIp(ip)).toBe(true));
  }

  for (const ip of ['::ffff:8.8.8.8', '64:ff9b:2::1', '2001:4860:4860::8888', '2003::1', '64:ff9b::808:808']) {
    test(`allows ${ip}`, () => expect(isDisallowedIp(ip)).toBe(false));
  }
});
