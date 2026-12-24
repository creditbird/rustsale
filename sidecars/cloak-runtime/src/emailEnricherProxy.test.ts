// RS #668: behind HTTP_PROXY / HTTPS_PROXY the proxy is asked for the checked address, never for the name.
import { expect, test } from 'bun:test';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';

const PUBLIC = '93.184.216.34';

// A child process, because the proxy variables apply to the whole process. Nothing leaves this machine:
// every request goes to the local proxy.
const CHILD = `
const { enrichEmailFromWebsite } = await import(process.env.ENRICHER);
for (const scheme of ['http', 'https']) {
  await enrichEmailFromWebsite(
    { url: scheme + '://pinned-name.test/', timeoutMs: 2000 },
    { dnsLookup: async () => ['${PUBLIC}'] },
  ).catch(() => {});
}
`;

test('the proxy receives the checked address', async () => {
  const requested: string[] = [];
  const proxy = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (data) => {
      const line = data.toString().split('\r\n')[0] ?? '';
      requested.push(line);
      const body = line.includes('/robots.txt') ? '' : '<a href="mailto:hi@pinned-name.test">mail</a>';
      socket.end(
        line.startsWith('CONNECT')
          ? 'HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
          : `HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
      );
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  try {
    const child = Bun.spawn([process.execPath, '-e', CHILD], {
      env: {
        PATH: process.env.PATH ?? '',
        ENRICHER: join(import.meta.dir, 'emailEnricher.ts'),
        HTTP_PROXY: url,
        HTTPS_PROXY: url,
      },
      stderr: 'inherit',
    });
    expect(await child.exited).toBe(0);
  } finally {
    proxy.close();
  }
  // Bun 1.3 writes the default port in the request target, 1.4 leaves it out.
  expect(requested.map((line) => line.replace(':80/', '/'))).toContain(`GET http://${PUBLIC}/ HTTP/1.1`);
  expect(requested).toContain(`CONNECT ${PUBLIC}:443 HTTP/1.1`);
  expect(requested.filter((line) => line.includes('pinned-name'))).toEqual([]);
}, 15_000);
