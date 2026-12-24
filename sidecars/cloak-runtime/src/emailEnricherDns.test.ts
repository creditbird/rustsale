// RS #669: the request limit and the site limit also cover the DNS lookup of each hop.
import { describe, expect, test } from 'bun:test';
import { enrichEmailFromWebsite } from './emailEnricher';

const PUBLIC = '93.184.216.34';
const never = () => new Promise<never>(() => {});
const guarded = <T>(run: Promise<T>) =>
  Promise.race([run, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('still waiting')), 3000))]);
const timedOut = { kind: 'transient_network', retryable: true };

describe('a stalled DNS lookup ends at the deadline', () => {
  test('a resolver that never answers stops at the request limit', async () => {
    const started = Date.now();
    const run = enrichEmailFromWebsite(
      { url: 'http://slow-dns.test/', timeoutMs: 500, siteDeadlineMs: 10_000 },
      { dnsLookup: never },
    );
    await expect(guarded(run)).rejects.toMatchObject(timedOut);
    expect(Date.now() - started).toBeLessThan(1500);
  }, 5000);

  test('the lookup and the request share one request limit', async () => {
    const started = Date.now();
    const run = enrichEmailFromWebsite(
      { url: 'http://slow-dns.test/', timeoutMs: 600, siteDeadlineMs: 10_000 },
      {
        dnsLookup: () => new Promise((resolve) => setTimeout(() => resolve([PUBLIC]), 400)),
        fetchFn: (_input, init) =>
          new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
      },
    );
    await expect(guarded(run)).rejects.toMatchObject(timedOut);
    // Lookup 400 ms + the 200 ms left. A fresh request timer would end at 1000 ms.
    expect(Date.now() - started).toBeLessThan(850);
  }, 5000);
});
