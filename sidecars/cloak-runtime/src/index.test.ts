import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enrichEmailFromWebsite,
  extractPrimaryEmail,
  isDisallowedIp,
  normalizeEmail,
} from './emailEnricher';
import { classifyGoogleMapsPageState, inspectGoogleMapsPage } from './googleMaps';
import {
  buildSearchRegionUrl,
  buildSearchUrl,
  canonicalizePlaceUrl,
  cleanPlaceName,
  coordinatesFromUrl,
  placeIdFromUrl,
  radiusToZoom,
  resolveGridCellTarget,
  scrapeUnitOnPage,
} from './googleMapsScraper';
import { dispatch, redirectConsoleToStderr, RuntimeFault, type RuntimeAdapter } from './index';
import {
  CloakRuntime,
  PINNED_CLOAKBROWSER_BINARY_VERSION,
  killProcessTree,
  persistentLaunchOptions,
  pinnedCloakBrowserBinaryVersion,
  preferredBrowserTransport,
  parseDevToolsWsEndpoint,
  waitForDevToolsWsEndpoint,
  buildWindowsChromiumArgs,
  assertDisplayForHeadedLaunch,
  resolveHeadless,
  HEADLESS_OZONE_ARGS,
  MISSING_DISPLAY_MESSAGE,
} from './runtime';

function runtime(overrides: Partial<RuntimeAdapter> = {}): RuntimeAdapter {
  return {
    runtimeStatus: async () => ({ installed: false }),
    ensureRuntime: async () => ({ installed: true }),
    launch: async () => ({ launched: true }),
    navigate: async () => ({ url: 'https://example.test', title: 'Example' }),
    evaluate: async () => ({ value: null }),
    screenshot: async () => ({ path: '/tmp/screenshot.png' }),
    healthCheck: async () => ({ state: 'ready' }),
    scrapeUnit: async () => ({ place_urls: [], reached_end: true, raw_listing_count: 0, subdivide_recommended: false }),
    enrichEmail: async () => ({ status: 'not_found', email: null, finalUrl: 'https://example.test' }),
    shutdown: async () => ({ stopped: true }),
    ...overrides,
  };
}

const linuxTest = process.platform === 'linux' ? test : test.skip;

function linuxProcessCommandLine(pid: number): string {
  if (process.platform !== 'linux') return '';
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch {
    return '';
  }
}

async function waitForLinuxCommandLine(pid: number, fragment: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (linuxProcessCommandLine(pid).includes(fragment)) return;
    await Bun.sleep(25);
  }
  expect(linuxProcessCommandLine(pid)).toContain(fragment);
}

async function waitForNoLinuxProcess(fragment: string): Promise<void> {
  if (process.platform !== 'linux') return;
  let matches: string[] = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    matches = readdirSync('/proc', { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .flatMap((entry) => {
        try {
          const commandLine = readFileSync(`/proc/${entry.name}/cmdline`, 'utf8').replaceAll('\0', ' ');
          return commandLine.includes(fragment) ? [commandLine] : [];
        } catch {
          return [];
        }
      });
    if (matches.length === 0) return;
    await Bun.sleep(50);
  }
  expect(matches).toEqual([]);
}

describe('cloak-runtime protocol', () => {
  test('returns a correlated typed error', async () => {
    const response = await dispatch(
      { id: '42', command: 'navigate', payload: { url: 'https://example.test' } },
      runtime({
        navigate: async () => {
          throw new RuntimeFault('navigation_timeout', 'navigation timed out', true);
        },
      }),
    );

    expect(response).toEqual({
      id: '42',
      ok: false,
      error: {
        kind: 'navigation_timeout',
        message: 'navigation timed out',
        retryable: true,
      },
    });
  });

  test('removes terminal escape sequences from correlated runtime errors', async () => {
    const response = await dispatch(
      { id: 'ansi-1', command: 'navigate', payload: { url: 'https://example.test' } },
      runtime({
        navigate: async () => {
          throw new RuntimeFault(
            'disconnected',
            '\u001b[2mTarget page, context or browser has been closed\u001b[22m\u001b]8;;https://example.test\u0007details\u001b]8;;\u0007',
            true,
          );
        },
      }),
    );

    expect(response).toEqual({
      id: 'ansi-1',
      ok: false,
      error: {
        kind: 'disconnected',
        message: 'Target page, context or browser has been closeddetails',
        retryable: true,
      },
    });
  });

  test('rejects an unknown command without losing correlation', async () => {
    const response = await dispatch(
      { id: 'abc', command: 'unknown', payload: {} } as never,
      runtime(),
    );

    expect(response).toEqual({
      id: 'abc',
      ok: false,
      error: {
        kind: 'invalid_input',
        message: 'unsupported runtime command: unknown',
        retryable: false,
      },
    });
  });

  test('dispatches runtime status through the injected adapter', async () => {
    const response = await dispatch(
      { id: 'status-1', command: 'runtime_status', payload: {} },
      runtime({ runtimeStatus: async () => ({ installed: true, version: '146.0.7680.177.5' }) }),
    );

    expect(response).toEqual({
      id: 'status-1',
      ok: true,
      result: { installed: true, version: '146.0.7680.177.5' },
    });
  });
});

async function inspectFixture(html: string, url: string) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Google Maps</title></head><body>${html}</body></html>`,
    { url },
  );
  const body = dom.window.document.body;
  Object.defineProperty(body, 'innerText', {
    configurable: true,
    value: body.textContent ?? '',
  });

  const globals = globalThis as unknown as {
    document?: Document;
    window?: Window & typeof globalThis;
  };
  const previousDocument = globals.document;
  const previousWindow = globals.window;
  globals.document = dom.window.document as unknown as Document;
  globals.window = dom.window as unknown as Window & typeof globalThis;
  try {
    return await inspectGoogleMapsPage({
      evaluate: async (pageFunction: () => unknown) => pageFunction(),
    } as never);
  } finally {
    if (previousDocument === undefined) delete globals.document;
    else globals.document = previousDocument;
    if (previousWindow === undefined) delete globals.window;
    else globals.window = previousWindow;
    dom.window.close();
  }
}

async function withFixturePage<T>(
  html: string,
  url: string,
  run: (page: never) => Promise<T>,
): Promise<T> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Google Maps</title></head><body>${html}</body></html>`,
    { url },
  );
  const body = dom.window.document.body;
  Object.defineProperty(body, 'innerText', {
    configurable: true,
    value: body.textContent ?? '',
  });
  const globals = globalThis as unknown as {
    document?: Document;
    window?: Window & typeof globalThis;
  };
  const previousDocument = globals.document;
  const previousWindow = globals.window;
  globals.document = dom.window.document as unknown as Document;
  globals.window = dom.window as unknown as Window & typeof globalThis;
  try {
    return await run({ evaluate: async (pageFunction: () => unknown) => pageFunction() } as never);
  } finally {
    if (previousDocument === undefined) delete globals.document;
    else globals.document = previousDocument;
    if (previousWindow === undefined) delete globals.window;
    else globals.window = previousWindow;
    dom.window.close();
  }
}

describe('empty_or_single_result (RS #551)', () => {
  const SEARCH_BOX = '<input id="searchboxinput" name="q" value="van tai">';
  const FIXTURE_BASE = 'http://127.0.0.1:19999/maps';
  const SEARCH_URL = `${FIXTURE_BASE}/search/van+tai`;
  const SINGLE_PLACE_HTML = `${SEARCH_BOX}
    <div><h1>Cafe Sam</h1>
      <button data-item-id="phone:tel:0900000567" aria-label="Phone: 0900 000 567">0900 000 567</button>
      <button data-item-id="address" aria-label="Address: 1 Le Loi, Q1">1 Le Loi, Q1</button>
      <p>One review says: try again later, they sell out</p>
    </div>
    <meta property="og:url" content="${FIXTURE_BASE}/place/Cafe+Sam/data=!4m7!3m6!1s0xcafe_sam!8m2!3d10.7769!4d106.7009">`;

  type Listing = {
    places?: Array<Record<string, unknown>>;
    place_urls?: string[];
    raw_listing_count: number;
    reached_end: boolean;
    subdivide_recommended: boolean;
  };
  const scrapeListing = async (html: string, extra: Record<string, unknown> = {}) =>
    (await withFixturePage(html, SEARCH_URL, (page) =>
      scrapeUnitOnPage(page, { ...payload, ...extra }, async (url) => ({
        url,
        title: 'Google Maps',
      })),
    )) as unknown as Listing;

  const payload = {
    profileDir: '/tmp/p',
    unitType: 'keyword_search',
    keyword: 'van tai',
    location: 'TP.HCM',
    baseUrl: FIXTURE_BASE,
  } as const;

  // RS #631: a place card that cannot be read is an error, never a completed 0-result unit.
  const NO_NAME_CARD = `${SEARCH_BOX}
    <div role="main"><h1></h1><button data-item-id="address">SECRET-CARD-COPY</button></div>
    <h1>Results</h1>
    <meta property="og:url" content="${FIXTURE_BASE}/place/Cafe+Sam/data=!4m7!3m6!1s0xcafe_sam">`;
  const NO_URL_CARD = `${SEARCH_BOX}
    <div role="main"><h1>Cafe Sam</h1><button data-item-id="address">SECRET-CARD-COPY</button></div>`;
  const UNITS = [
    ['keyword', {}],
    ['grid', { unitType: 'grid_cell', unitPayload: { center_lat: 10.77, center_lng: 106.7 } }],
  ] as const;

  for (const [unit, extra] of UNITS) {
    test.each([
      ['no readable name', NO_NAME_CARD],
      ['no place URL', NO_URL_CARD],
    ])(`RS #631: ${unit} unit, single place card with %s fails instead of completing 0`, async (_label, html) => {
      expect((await inspectFixture(html, SEARCH_URL)).hasPlaceDetail).toBe(true);
      let caught: unknown;
      try {
        await scrapeListing(html, extra);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RuntimeFault);
      const fault = caught as RuntimeFault;
      expect(fault.kind).toBe('invalid_response');
      expect(fault.retryable).toBe(true);
      for (const leak of ['SECRET-CARD-COPY', 'Cafe', 'van tai', 'van+tai', 'http', '127.0.0.1']) {
        expect(fault.message).not.toContain(leak);
      }
    });
  }

  test('classifies unrecognised-locale 0 results and feedless single places', () => {
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/search/van+tai',
        hasSearchBox: true,
        bodyText: '検索結果はありません',
      }),
    ).toBe('empty_results');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/search/van+tai',
        hasPlaceDetail: true,
        bodyText: 'Cafe Sam — a review says try again later',
      }),
    ).toBe('empty_or_single_result');
  });

  test('real selector_changed diagnostics are preserved', () => {
    // No search shell at all: unknown page, DOM changed.
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/search/cafe',
        bodyText: 'Google Maps search shell with an unrecognized result layout',
      }),
    ).toBe('selector_changed');
    // Place links exist but the feed container is gone: feed selector drifted.
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/search/cafe',
        hasSearchBox: true,
        hasPlaceLinks: true,
        bodyText: 'Cafe Sam · Cafe Lam',
      }),
    ).toBe('selector_changed');
    // HTTP 5xx error page, even with the search box and a heading.
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/search/cafe',
        title: 'Error 500 (Server Error)',
        hasSearchBox: true,
        hasPlaceDetail: true,
        bodyText: "500. That's an error. The server encountered an error.",
      }),
    ).toBe('selector_changed');
  });

  test('known empty-result copy (EN/VI) is still empty_results', async () => {
    for (const copy of [
      "Google Maps can't find van tai",
      'Google Maps không thể tìm thấy van tai',
      'Không tìm thấy kết quả nào',
    ]) {
      const result = await inspectFixture(
        `${SEARCH_BOX}<div role="main"><p>${copy}</p></div>`,
        SEARCH_URL,
      );
      expect(result.state).toBe('empty_results');
    }
  });

  test.each([
    ['non-EN/VI phrase (JA)', '検索結果はありません'],
    ['non-EN/VI phrase (TH)', 'ไม่พบผลลัพธ์'],
  ])('0 results, %s: unit completes with 0 places', async (_label, copy) => {
    const html = `${SEARCH_BOX}<div role="main"><p>${copy}</p></div>`;
    expect((await inspectFixture(html, SEARCH_URL)).state).toBe('empty_results');
    const result = await scrapeListing(html);
    expect(result).toEqual({
      place_urls: [],
      reached_end: true,
      raw_listing_count: 0,
      subdivide_recommended: false,
    });
  });

  test('one place without div[role=feed] extracts exactly one place', async () => {
    expect((await inspectFixture(SINGLE_PLACE_HTML, SEARCH_URL)).state).toBe(
      'empty_or_single_result',
    );
    const result = await scrapeListing(SINGLE_PLACE_HTML);
    expect(result.raw_listing_count).toBe(1);
    expect(result.places).toHaveLength(1);
    expect(result.places?.[0]).toMatchObject({
      name: 'Cafe Sam',
      phone: '0900000567',
      place_id: '0xcafe_sam',
      canonical_url: `${FIXTURE_BASE}/place/Cafe+Sam/data=!4m7!3m6!1s0xcafe_sam!8m2!3d10.7769!4d106.7009`,
    });

    const grid = await scrapeListing(SINGLE_PLACE_HTML, {
      unitType: 'grid_cell',
      unitPayload: { center_lat: 10.77, center_lng: 106.7, radius_m: 500 },
    });
    expect(grid.place_urls).toHaveLength(1);
    expect(grid.raw_listing_count).toBe(1);
  });

  describe('B1: DOM drift on /maps/place/ pages is not swallowed', () => {
    const PLACE_URL = `${FIXTURE_BASE}/place/Cafe+Sam/data=!4m7!3m6!1s0xcafe_sam!8m2!3d10.7769!4d106.7009`;
    const placePayload = {
      profileDir: '/tmp/p',
      unitType: 'place',
      baseUrl: FIXTURE_BASE,
      unitPayload: { place_url: PLACE_URL },
    } as const;
    const runUnit = async (html: string, pagePayload: Record<string, unknown>, pageUrl: string) => {
      let caught: unknown;
      try {
        await withFixturePage(html, pageUrl, (page) =>
          scrapeUnitOnPage(page, pagePayload as never, async (url) => ({ url: pageUrl || url, title: 'Google Maps' })),
        );
      } catch (err) {
        caught = err;
      }
      return caught;
    };
    const expectSelectorChanged = (caught: unknown) => {
      expect(caught).toBeInstanceOf(RuntimeFault);
      expect((caught as RuntimeFault).kind).toBe('selector_changed');
      expect((caught as RuntimeFault).retryable).toBe(false);
    };
    const expectPlaceNotLoaded = (caught: unknown) => {
      expect(caught).toBeInstanceOf(RuntimeFault);
      const fault = caught as RuntimeFault;
      expect(fault.kind).toBe('transient_network');
      expect(fault.retryable).toBe(true);
      expect(fault.message).toMatch(/^Google Maps place page did not load\b/);
      expect(fault.message).toContain('(diag ');
      expect(fault.message).toContain('state=place_not_loaded');
      expect(fault.message).toContain('urlKind=place');
      expect(Buffer.byteLength(fault.message)).toBeLessThan(500);
      for (const leak of ['Van tai', 'Cafe', 'Hanoi', 'http', '127.0.0.1']) {
        expect(fault.message).not.toContain(leak);
      }
    };
    type PageLoad = { html: string; url?: string; title?: string };
    const runUnitLoads = async (
      loads: PageLoad[],
      pagePayload: Record<string, unknown>,
      initialUrl: string,
    ) => {
      const navigations: string[] = [];
      let result: unknown;
      let caught: unknown;
      await withFixturePage(loads[0].html, loads[0].url ?? initialUrl, async (page) => {
        const applyLoad = (load: PageLoad) => {
          document.body.innerHTML = load.html;
          Object.defineProperty(document.body, 'innerText', {
            configurable: true,
            value: document.body.textContent ?? '',
          });
          if (load.title !== undefined) document.title = load.title;
          if (load.url) {
            const parsed = new URL(load.url);
            window.history.replaceState(null, '', `${parsed.pathname}${parsed.search}${parsed.hash}`);
          }
        };
        try {
          result = await scrapeUnitOnPage(page, pagePayload as never, async (url) => {
            const idx = Math.min(navigations.length, loads.length - 1);
            navigations.push(url);
            const load = loads[idx];
            applyLoad(load);
            return { url: load.url ?? initialUrl ?? url, title: load.title ?? 'Google Maps' };
          });
        } catch (err) {
          caught = err;
        }
      });
      return { result, caught, navigations };
    };

    const HANOI_PLACE_URL = `${FIXTURE_BASE}/place/Hanoi+Opera+House/data=!4m6!3m5!1s0x3135abebf87e0011:0x647af200da508d2b!8m2!3d21.0242501!4d105.8576249`;
    const HANOI_PLACE_HTML = readFileSync(
      new URL('./test-fixtures/maps-single-place-before-rewrite-en.html', import.meta.url),
      'utf8',
    );
    const UNLOADED_PLACE_HTML = `${SEARCH_BOX}<div><p>Van tai</p></div>`;
    const hanoiPlacePayload = {
      profileDir: '/tmp/p',
      unitType: 'place',
      baseUrl: FIXTURE_BASE,
      unitPayload: { place_url: HANOI_PLACE_URL },
    } as const;

    test('classifier: /maps/place/ with only a search box is place_not_loaded; rendered unknown layouts stay selector_changed', async () => {
      expect(
        classifyGoogleMapsPageState({
          url: PLACE_URL,
          hasSearchBox: true,
          bodyText: 'Van tai',
        }),
      ).toBe('place_not_loaded');
      expect((await inspectFixture(UNLOADED_PLACE_HTML, PLACE_URL)).state).toBe(
        'place_not_loaded',
      );
      // Rendered pages with [role=main], h1, data rows, or place links remain selector_changed.
      expect(
        (await inspectFixture(`${SEARCH_BOX}<div role="main"><p>Unrecognised</p></div>`, PLACE_URL)).state,
      ).toBe('selector_changed');
      expect(
        (await inspectFixture(`${SEARCH_BOX}<div><h1>Cafe Sam</h1><p>Renamed</p></div>`, PLACE_URL)).state,
      ).toBe('selector_changed');
      expect(
        (await inspectFixture(`${SEARCH_BOX}<div><button data-item-id="address">1 Le Loi</button></div>`, PLACE_URL)).state,
      ).toBe('selector_changed');
      expect(
        (await inspectFixture(`${SEARCH_BOX}<div><a href="${PLACE_URL}">Cafe Sam</a></div>`, PLACE_URL)).state,
      ).toBe('selector_changed');
    });

    test('P1: place unit, page reduced to the search box reloads once then fails retryable', async () => {
      const { caught, navigations } = await runUnitLoads(
        [{ html: UNLOADED_PLACE_HTML }, { html: UNLOADED_PLACE_HTML }],
        placePayload,
        PLACE_URL,
      );
      expect(navigations).toHaveLength(2);
      expectPlaceNotLoaded(caught);
    });

    test('P1b: place unit, h1 outside [role=main] and data rows renamed -> selector_changed (no half-empty place)', async () => {
      const html = `${SEARCH_BOX}<div role="main"><p>loading</p></div>
        <div><h1>Cafe Sam</h1>
          <button data-row="phone" aria-label="Phone: 0900 000 567">0900 000 567</button>
          <button data-row="addr" aria-label="Address: 1 Le Loi, Q1">1 Le Loi, Q1</button>
        </div>`;
      expectSelectorChanged(await runUnit(html, placePayload, PLACE_URL));
    });

    test('P9: keyword unit redirected to an unloaded /maps/place/ page reloads once then fails retryable', async () => {
      const { caught, navigations } = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: PLACE_URL },
          { html: UNLOADED_PLACE_HTML, url: PLACE_URL },
        ],
        payload,
        PLACE_URL,
      );
      expect(navigations).toHaveLength(2);
      expect(navigations[1]).toContain('/maps/place/');
      expectPlaceNotLoaded(caught);
    });

    test('RS #682 (a): place unit not rendered on first load succeeds on second load', async () => {
      const { result, caught, navigations } = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: HANOI_PLACE_URL },
          { html: HANOI_PLACE_HTML, url: HANOI_PLACE_URL },
        ],
        hanoiPlacePayload,
        HANOI_PLACE_URL,
      );
      expect(caught).toBeUndefined();
      expect(navigations).toHaveLength(2);
      expect(navigations[1]).toContain('/maps/place/');
      expect(result).toMatchObject({
        name: 'Hanoi Opera House',
        phone: '0900000000',
        place_id: '0x3135abebf87e0011:0x647af200da508d2b',
        canonical_url: HANOI_PLACE_URL,
      });
    });

    test('RS #682 (a): keyword and grid units redirected to unloaded /maps/place/ succeed on second load', async () => {
      const kw = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: HANOI_PLACE_URL },
          { html: HANOI_PLACE_HTML, url: HANOI_PLACE_URL },
        ],
        payload,
        HANOI_PLACE_URL,
      );
      expect(kw.caught).toBeUndefined();
      expect(kw.navigations).toHaveLength(2);
      expect(kw.navigations[1]).toContain('/maps/place/');
      expect(kw.result).toMatchObject({
        places: [
          {
            name: 'Hanoi Opera House',
            phone: '0900000000',
            place_id: '0x3135abebf87e0011:0x647af200da508d2b',
            canonical_url: HANOI_PLACE_URL,
          },
        ],
        raw_listing_count: 1,
        reached_end: true,
      });

      const gridPayload = {
        ...payload,
        unitType: 'grid_cell',
        unitPayload: { center_lat: 21.02, center_lng: 105.85 },
      };
      const grid = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: HANOI_PLACE_URL },
          { html: HANOI_PLACE_HTML, url: HANOI_PLACE_URL },
        ],
        gridPayload,
        HANOI_PLACE_URL,
      );
      expect(grid.caught).toBeUndefined();
      expect(grid.navigations).toHaveLength(2);
      expect(grid.navigations[1]).toContain('/maps/place/');
      expect(grid.result).toMatchObject({
        place_urls: [HANOI_PLACE_URL],
        raw_listing_count: 1,
        reached_end: true,
      });
    });

    test('RS #682: place page rendered on first load does not reload (and unknown layout does not reload)', async () => {
      const directPlace = await runUnitLoads(
        [{ html: HANOI_PLACE_HTML, url: HANOI_PLACE_URL }],
        hanoiPlacePayload,
        HANOI_PLACE_URL,
      );
      expect(directPlace.caught).toBeUndefined();
      expect(directPlace.navigations).toHaveLength(1);
      expect(directPlace.result).toMatchObject({ name: 'Hanoi Opera House' });

      const directKw = await runUnitLoads(
        [{ html: HANOI_PLACE_HTML, url: HANOI_PLACE_URL }],
        payload,
        HANOI_PLACE_URL,
      );
      expect(directKw.caught).toBeUndefined();
      expect(directKw.navigations).toHaveLength(1);
      expect(directKw.result).toMatchObject({
        places: [{ name: 'Hanoi Opera House' }],
        raw_listing_count: 1,
      });

      const driftHtml = `${SEARCH_BOX}<div role="main"><p>loading</p></div>
        <div><h1>Cafe Sam</h1>
          <button data-row="phone" aria-label="Phone: 0900 000 567">0900 000 567</button>
        </div>`;
      const drift = await runUnitLoads(
        [{ html: driftHtml, url: PLACE_URL }],
        placePayload,
        PLACE_URL,
      );
      expect(drift.navigations).toHaveLength(1);
      expectSelectorChanged(drift.caught);
    });

    test('RS #682: second load hitting captcha, consent, or rate limit surfaces the block without reloading again', async () => {
      const SORRY_URL = 'http://127.0.0.1:19999/sorry/index';
      const CAPTCHA_HTML =
        '<form id="captcha-form"><p>Our systems have detected unusual traffic</p></form>';

      const placeCaptcha = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: HANOI_PLACE_URL },
          { html: CAPTCHA_HTML, url: SORRY_URL },
        ],
        hanoiPlacePayload,
        HANOI_PLACE_URL,
      );
      expect(placeCaptcha.navigations).toHaveLength(2);
      expect(placeCaptcha.caught).toBeInstanceOf(RuntimeFault);
      expect(placeCaptcha.caught).toMatchObject({
        kind: 'captcha',
        retryable: false,
        blockedUrl: SORRY_URL,
      });

      const kwCaptcha = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: HANOI_PLACE_URL },
          { html: CAPTCHA_HTML, url: SORRY_URL },
        ],
        payload,
        HANOI_PLACE_URL,
      );
      expect(kwCaptcha.navigations).toHaveLength(2);
      expect(kwCaptcha.caught).toBeInstanceOf(RuntimeFault);
      expect(kwCaptcha.caught).toMatchObject({
        kind: 'captcha',
        retryable: false,
        blockedUrl: SORRY_URL,
      });

      const consent = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: HANOI_PLACE_URL },
          {
            html: '<div role="dialog"><button aria-label="consent">Accept all</button></div>',
            url: HANOI_PLACE_URL,
          },
        ],
        hanoiPlacePayload,
        HANOI_PLACE_URL,
      );
      expect(consent.navigations).toHaveLength(2);
      expect(consent.caught).toMatchObject({ kind: 'consent_required', retryable: false });

      const rateLimited = await runUnitLoads(
        [
          { html: UNLOADED_PLACE_HTML, url: HANOI_PLACE_URL },
          { html: '<p>Too many requests. Try again later.</p>', url: HANOI_PLACE_URL },
        ],
        payload,
        HANOI_PLACE_URL,
      );
      expect(rateLimited.navigations).toHaveLength(2);
      expect(rateLimited.caught).toMatchObject({ kind: 'rate_limited', retryable: true });
    });

    test('RS #682: /maps/place/ with an empty h1 outside [role=main] is place_not_loaded and reloads once', async () => {
      const emptyH1Shell = `${SEARCH_BOX}<h1 class="sr-only"> </h1><div><p>Van tai</p></div>`;
      expect((await inspectFixture(emptyH1Shell, PLACE_URL)).state).toBe('place_not_loaded');

      const { caught, navigations } = await runUnitLoads(
        [
          { html: emptyH1Shell, url: PLACE_URL },
          { html: emptyH1Shell, url: PLACE_URL },
        ],
        placePayload,
        PLACE_URL,
      );
      expect(navigations).toHaveLength(2);
      expectPlaceNotLoaded(caught);
    });

    test('RS #682: selector_changed fault includes a compact diagnostic summary without leaking page content', async () => {
      const driftHtml = `${SEARCH_BOX}<div role="main"><p>SECRET-DRIFT-COPY</p></div>
        <div><h1>Cafe Sam</h1><button data-row="phone">0900 000 567</button></div>`;
      const { caught, navigations } = await runUnitLoads(
        [{ html: driftHtml, url: PLACE_URL }],
        placePayload,
        PLACE_URL,
      );
      expect(navigations).toHaveLength(1);
      expectSelectorChanged(caught);
      const fault = caught as RuntimeFault;
      expect(fault.message).toMatch(
        /^Google Maps page did not expose a known result or place selector\b/,
      );
      expect(fault.message).toContain('(diag ');
      expect(fault.message).toContain('state=selector_changed');
      expect(fault.message).toContain('headings=1');
      expect(fault.message).toMatch(/polls=\d+ waitedMs=\d+/);
      expect(Buffer.byteLength(fault.message)).toBeLessThan(500);
      for (const leak of ['SECRET-DRIFT-COPY', 'Cafe', '0900', 'http', '127.0.0.1']) {
        expect(fault.message).not.toContain(leak);
      }
    });

    test('place unit with a real place card (data rows) still extracts the place', async () => {
      const html = `${SEARCH_BOX}<div><h1>Cafe Sam</h1>
        <button data-item-id="phone:tel:0900000567" aria-label="Phone: 0900 000 567">0900 000 567</button>
        <button data-item-id="address" aria-label="Address: 1 Le Loi, Q1">1 Le Loi, Q1</button></div>`;
      const place = (await withFixturePage(html, PLACE_URL, (page) =>
        scrapeUnitOnPage(page, placePayload as never, async (url) => ({ url: PLACE_URL || url, title: 'Google Maps' })),
      )) as unknown as { name: string; phone: string };
      expect(place).toMatchObject({ name: 'Cafe Sam', phone: '0900000567' });
    });
  });

  test('a 5xx page still fails the unit as selector_changed', async () => {
    const html = `${SEARCH_BOX}<h1>Error</h1><p>500. That's an error. The server encountered an error.</p>`;
    let caught: unknown;
    try {
      await withFixturePage(html, SEARCH_URL, (page) =>
        scrapeUnitOnPage(page, payload, async (url) => ({ url, title: 'Error 500' })),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RuntimeFault);
    expect((caught as RuntimeFault).kind).toBe('selector_changed');
    expect((caught as RuntimeFault).retryable).toBe(false);
  });
});

describe('browser process cleanup', () => {
  linuxTest('launch_cleans_stale_profile_processes_before_start', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rustsale-launch-clean-'));
    const profileDir = join(root, 'profile');
    mkdirSync(profileDir, { recursive: true });
    const singletonFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
    for (const name of singletonFiles) {
      await Bun.write(join(profileDir, name), 'stale');
    }
    const child = Bun.spawn(
      [process.execPath, '-e', 'setInterval(() => {}, 1000)', `--user-data-dir=${profileDir}`],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
    );
    const instance = new CloakRuntime({ cacheDir: join(root, 'cache') });
    let launchStarted = false;
    let staleProcessAliveAtStart = true;
    let singletonLockAtStart = true;
    (instance as unknown as {
      launchWindowsCdp: () => Promise<never>;
    }).launchWindowsCdp = async () => {
      launchStarted = true;
      staleProcessAliveAtStart = linuxProcessCommandLine(child.pid).length > 0;
      singletonLockAtStart = existsSync(join(profileDir, 'SingletonLock'));
      throw new RuntimeFault('browser_startup', 'stop-after-cleanup', false);
    };

    const originalTransport = process.env.RUSTSALE_BROWSER_TRANSPORT;
    process.env.RUSTSALE_BROWSER_TRANSPORT = 'cdp-websocket';
    try {
      await waitForLinuxCommandLine(child.pid, profileDir);
      await expect(instance.launch({ profileDir, headless: true })).rejects.toThrow(
        'stop-after-cleanup',
      );
      expect(launchStarted).toBe(true);
      expect(staleProcessAliveAtStart).toBe(false);
      expect(singletonLockAtStart).toBe(false);
    } finally {
      if (originalTransport) process.env.RUSTSALE_BROWSER_TRANSPORT = originalTransport;
      else delete process.env.RUSTSALE_BROWSER_TRANSPORT;
      child.kill('SIGKILL');
      await child.exited;
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  linuxTest('kill_process_tree_ignores_unrelated_process_with_path_in_argv', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rustsale-kill-tree-'));
    const profileDir = join(root, 'profile');
    const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)', profileDir], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      await waitForLinuxCommandLine(child.pid, profileDir);
      killProcessTree(undefined, profileDir);
      await Bun.sleep(300);
      expect(linuxProcessCommandLine(child.pid)).toContain(profileDir);
    } finally {
      child.kill('SIGKILL');
      await child.exited;
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('stdout protocol channel', () => {
  test('console.log and friends go to stderr, not the protocol stdout', () => {
    const errors: unknown[][] = [];
    const fake = {
      log: (..._args: unknown[]) => {
        throw new Error('log must be redirected');
      },
      info: (..._args: unknown[]) => {
        throw new Error('info must be redirected');
      },
      debug: (..._args: unknown[]) => {
        throw new Error('debug must be redirected');
      },
      error: (...args: unknown[]) => {
        errors.push(args);
      },
    };

    redirectConsoleToStderr(fake);
    fake.log('a');
    fake.info('b');
    fake.debug('c');

    expect(errors).toEqual([['a'], ['b'], ['c']]);
  });
});

describe('sidecar lifecycle', () => {
  test(
    'evaluate_clears_timeout_timer',
    async () => {
      const fixture = join(import.meta.dir, 'test-fixtures', 'evaluate-once-sidecar.ts');
      const child = Bun.spawn([process.execPath, fixture], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let stdout = '';
      child.stdin.write(
        `${JSON.stringify({
          id: 'eval-1',
          command: 'evaluate',
          payload: { expression: '1', timeoutMs: 3_000 },
        })}\n`,
      );
      child.stdin.end();

      const responseDeadline = Date.now() + 10_000;
      while (!stdout.includes('"ok":true') && Date.now() < responseDeadline) {
        const { value, done } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }

      const outcome = await Promise.race([
        child.exited.then((code) => ({ code })),
        Bun.sleep(2_000).then(() => ({ code: 'timeout' as const })),
      ]);
      if (outcome.code === 'timeout') {
        child.kill('SIGKILL');
      }
      await child.exited;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }

      expect(stdout).toContain('"id":"eval-1"');
      expect(stdout).toContain('"ok":true');
      expect(outcome.code).toBe(0);
    },
    20_000,
  );

  test('evaluate_reports_evaluation_timeout_when_expression_stalls', async () => {
    const instance = new CloakRuntime();
    (instance as unknown as { page: unknown }).page = {
      isClosed: () => false,
      evaluate: () => new Promise(() => {}),
    };

    await expect(
      instance.evaluate({ expression: 'await new Promise(() => {})', timeoutMs: 25 }),
    ).rejects.toMatchObject({ kind: 'evaluation_timeout', retryable: true });
  });
});

describe('Google Maps block detection', () => {
  test('pins the official CloakBrowser binary released for each supported platform', () => {
    expect(pinnedCloakBrowserBinaryVersion('linux', 'x64')).toBe('146.0.7680.177.5');
    expect(pinnedCloakBrowserBinaryVersion('linux', 'arm64')).toBe('146.0.7680.177.3');
    expect(pinnedCloakBrowserBinaryVersion('darwin', 'x64')).toBe('145.0.7632.109.2');
    expect(pinnedCloakBrowserBinaryVersion('darwin', 'arm64')).toBe('145.0.7632.109.2');
    expect(pinnedCloakBrowserBinaryVersion('win32', 'x64')).toBe('146.0.7680.177.5');
    expect(() => pinnedCloakBrowserBinaryVersion('win32', 'arm64')).toThrow(
      'unsupported CloakBrowser platform',
    );
  });

  test('classifies ready, empty, captcha, consent, rate limit, blank pages, and selector drift', () => {
    expect(classifyGoogleMapsPageState({ url: 'https://google.com/maps', hasFeed: true })).toBe(
      'ready',
    );
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps',
        bodyText: 'No results found',
      }),
    ).toBe('empty_results');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps',
        bodyText: "Google Maps can't find zzqv-production-qa-1785045000",
      }),
    ).toBe('empty_results');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/sorry/index',
        bodyText: 'Our systems have detected unusual traffic',
      }),
    ).toBe('captcha');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://consent.google.com',
        hasConsentDialog: true,
      }),
    ).toBe('consent_required');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps',
        bodyText: 'Too many requests. Try again later.',
      }),
    ).toBe('rate_limited');
    expect(classifyGoogleMapsPageState({ url: 'https://google.com/maps' })).toBe('blank_page');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps/search/cafe',
        bodyText: 'Google Maps search shell with an unrecognized result layout',
      }),
    ).toBe(
      'selector_changed',
    );
  });

  test('structural feed evidence outranks incidental body text', () => {
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps/search/cafe',
        hasFeed: true,
        bodyText: 'Pho Sam — "they sell out by noon, try again later" · No results found nearby',
      }),
    ).toBe('ready');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps/place/Pho-Sam',
        hasPlaceHeading: true,
        bodyText: 'One review mentions the rate limit on their loyalty card.',
      }),
    ).toBe('ready');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps/search/quan-an',
        hasFeed: true,
        bodyText: 'Quán ăn ngon — "tôi đồng ý với đánh giá trước, quá nhiều yêu cầu nên phải thử lại sau"',
      }),
    ).toBe('ready');
  });

  test('detects Vietnamese consent and rate limits when structural feed is absent', () => {
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps',
        hasFeed: false,
        bodyText: 'Trước khi tiếp tục đến Google, vui lòng xem xét điều khoản...',
      }),
    ).toBe('consent_required');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps/search/cafe',
        hasFeed: false,
        bodyText: 'Google Maps không thể tìm thấy bất kỳ kết quả nào cho tìm kiếm của bạn.',
      }),
    ).toBe('empty_results');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://google.com/maps',
        hasFeed: false,
        bodyText: 'Quá nhiều yêu cầu, vui lòng thử lại sau.',
      }),
    ).toBe('rate_limited');
  });

  test('classify_feed_with_harmless_aria_label_is_ready', async () => {
    const harmless = await inspectFixture(
      '<div role="feed"><h1>Results</h1></div><button aria-label="Chấp nhận quảng cáo">Ads</button>',
      'https://www.google.com/maps/search/cafe',
    );
    expect(harmless.state).toBe('ready');

    const consent = await inspectFixture(
      '<div role="dialog"><button aria-label="Chấp nhận tất cả">OK</button></div>',
      'https://www.google.com/maps',
    );
    expect(consent.state).toBe('consent_required');
  }, 30_000);

  test('classify_place_with_empty_h1_is_place_unavailable', async () => {
    const gone = await inspectFixture(
      '<div role="main"><h1 class="sr-only"> </h1><button aria-label="Zoom in">+</button></div>',
      'https://www.google.com/maps/place/?q=place_id:ChIJdoesnotexist',
    );
    expect(gone.state).toBe('place_unavailable');

    const goneWithMessage = await inspectFixture(
      '<div role="main"><h1 class="sr-only"> </h1><button aria-label="Zoom in">+</button><p>Google Maps can\'t find ChIJdoesnotexist</p></div>',
      'https://www.google.com/maps/place/?q=place_id:ChIJdoesnotexist',
    );
    expect(goneWithMessage.state).toBe('place_unavailable');

    const goneIconOnly = await inspectFixture(
      '<div role="main"><h1 class="sr-only"> </h1><button aria-label="Zoom in"></button></div>',
      'https://www.google.com/maps/place/?q=place_id:ChIJdoesnotexist',
    );
    expect(goneIconOnly.state).toBe('place_unavailable');

    const real = await inspectFixture(
      '<div role="main"><h1>Cafe Sam</h1><button data-item-id="address">1 Le Loi</button></div>',
      'https://www.google.com/maps/place/Cafe+Sam',
    );
    expect(real.state).toBe('ready');

    const emptySearch = await inspectFixture(
      '<div role="main"><p>Google Maps can\'t find ChIJdoesnotexist</p></div>',
      'https://www.google.com/maps/search/ChIJdoesnotexist',
    );
    expect(emptySearch.state).toBe('empty_results');
  });

  test('classify_error_page_with_h1_is_not_ready', () => {
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/place/Example',
        title: 'Error 500 (Server Error)',
        hasPlaceHeading: true,
        bodyText: 'Error Server Error',
      }),
    ).toBe('selector_changed');
  });

  test('a challenge overlay is detected even while the feed DOM survives', () => {
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/search/cafe',
        hasFeed: true,
        hasCaptchaChallenge: true,
        bodyText: 'Cafe Sam · Cafe Lam · Cafe Trung',
      }),
    ).toBe('captcha');
  });

  test('genuine blocks still outrank structural evidence', () => {
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/sorry/index',
        hasPlaceHeading: true,
        bodyText: 'Our systems have detected unusual traffic',
      }),
    ).toBe('captcha');
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps',
        hasFeed: true,
        hasConsentDialog: true,
      }),
    ).toBe('consent_required');
  });

  test('captcha relaunch reuses the exact persistent profile in headed mode', () => {
    const profileDir = '/app-data/google-maps/jobs/job-1/profile';
    const headless = persistentLaunchOptions({ profileDir, headless: true });
    const headed = persistentLaunchOptions({
      profileDir,
      headless: false,
      startUrl: 'https://www.google.com/sorry/index',
    });

    expect(headless.userDataDir).toBe(profileDir);
    expect(headed.userDataDir).toBe(headless.userDataDir);
    expect(headed.headless).toBe(false);
    expect(headed.args).toEqual([]);
  });

  describe('headless wire flag and display guard (RS #335)', () => {
    test('resolveHeadless only opens a window for an explicit false', () => {
      expect(resolveHeadless(true)).toBe(true);
      expect(resolveHeadless(false)).toBe(false);
      for (const bad of [undefined, null, 0, '', 'false', 'no', {}, []]) {
        expect(resolveHeadless(bad)).toBe(true);
      }
    });

    test('headless launch options force headless and never touch a display backend on linux', () => {
      const profileDir = '/tmp/profile';
      const missing = persistentLaunchOptions({ profileDir } as never);
      expect(missing.headless).toBe(true);
      const nullish = persistentLaunchOptions({ profileDir, headless: null } as never);
      expect(nullish.headless).toBe(true);
      if (process.platform === 'linux') {
        for (const opts of [missing, nullish, persistentLaunchOptions({ profileDir, headless: true })]) {
          expect(opts.args).toEqual([...HEADLESS_OZONE_ARGS]);
        }
        expect(HEADLESS_OZONE_ARGS).toContain('--ozone-platform=headless');
      }
    });

    test('headless Chromium args carry ozone headless on linux and keep stealth args', () => {
      const args = buildWindowsChromiumArgs({ profileDir: '/tmp/p', headless: true });
      expect(args).toContain('--headless');
      if (process.platform === 'linux') expect(args).toContain('--ozone-platform=headless');
      expect(args.some((arg) => arg.startsWith('--fingerprint'))).toBe(true);
      const headed = buildWindowsChromiumArgs({ profileDir: '/tmp/p', headless: false });
      expect(headed).not.toContain('--headless');
      expect(headed).not.toContain('--ozone-platform=headless');
    });

    test('headed launch on linux without DISPLAY and WAYLAND_DISPLAY fails fast and non-retryable', () => {
      for (const env of [{}, { DISPLAY: '', WAYLAND_DISPLAY: '' }, { DISPLAY: '  ', WAYLAND_DISPLAY: '\t' }]) {
        let caught: unknown;
        try {
          assertDisplayForHeadedLaunch(false, 'linux', env);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(RuntimeFault);
        const fault = caught as RuntimeFault;
        expect(fault.kind).toBe('browser_startup');
        expect(fault.retryable).toBe(false);
        expect(fault.message).toBe(MISSING_DISPLAY_MESSAGE);
      }
    });

    test('display guard allows headless, non-linux, X11 and Wayland sessions', () => {
      expect(() => assertDisplayForHeadedLaunch(true, 'linux', {})).not.toThrow();
      expect(() => assertDisplayForHeadedLaunch(false, 'win32', {})).not.toThrow();
      expect(() => assertDisplayForHeadedLaunch(false, 'darwin', {})).not.toThrow();
      expect(() => assertDisplayForHeadedLaunch(false, 'linux', { DISPLAY: ':0' })).not.toThrow();
      expect(() =>
        assertDisplayForHeadedLaunch(false, 'linux', { WAYLAND_DISPLAY: 'wayland-0' }),
      ).not.toThrow();
    });

    test('CloakRuntime.launch rejects headed linux launch without a display before spawning Chromium', async () => {
      if (process.platform !== 'linux') return;
      const savedX = process.env.DISPLAY;
      const savedW = process.env.WAYLAND_DISPLAY;
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
      try {
        const instance = new CloakRuntime();
        const error = await instance
          .launch({ profileDir: '/tmp/rs-never-created-profile', headless: false })
          .then(() => null, (e: unknown) => e);
        expect(error).toBeInstanceOf(RuntimeFault);
        expect((error as RuntimeFault).kind).toBe('browser_startup');
        expect((error as RuntimeFault).retryable).toBe(false);
      } finally {
        if (savedX !== undefined) process.env.DISPLAY = savedX;
        if (savedW !== undefined) process.env.WAYLAND_DISPLAY = savedW;
      }
    });
  });

  describe('Browser transport and Windows CDP launcher', () => {
    test('selects cdp-websocket on win32 and playwright-pipe on unix', () => {
      const originalEnv = process.env.RUSTSALE_BROWSER_TRANSPORT;
      delete process.env.RUSTSALE_BROWSER_TRANSPORT;
      try {
        expect(preferredBrowserTransport('win32')).toBe('cdp-websocket');
        expect(preferredBrowserTransport('linux')).toBe('playwright-pipe');
        expect(preferredBrowserTransport('darwin')).toBe('playwright-pipe');
      } finally {
        if (originalEnv) process.env.RUSTSALE_BROWSER_TRANSPORT = originalEnv;
        else delete process.env.RUSTSALE_BROWSER_TRANSPORT;
      }
    });

    test('honors explicit RUSTSALE_BROWSER_TRANSPORT environment override', () => {
      const originalEnv = process.env.RUSTSALE_BROWSER_TRANSPORT;
      try {
        process.env.RUSTSALE_BROWSER_TRANSPORT = 'cdp-websocket';
        expect(preferredBrowserTransport('linux')).toBe('cdp-websocket');

        process.env.RUSTSALE_BROWSER_TRANSPORT = 'pipe';
        expect(preferredBrowserTransport('win32')).toBe('playwright-pipe');
      } finally {
        if (originalEnv) process.env.RUSTSALE_BROWSER_TRANSPORT = originalEnv;
        else delete process.env.RUSTSALE_BROWSER_TRANSPORT;
      }
    });

    test('parses loopback DevTools ws endpoint from Chromium output', () => {
      const logLine = 'DevTools listening on ws://127.0.0.1:49152/devtools/browser/abc-123-def';
      expect(parseDevToolsWsEndpoint(logLine)).toBe('ws://127.0.0.1:49152/devtools/browser/abc-123-def');
      expect(parseDevToolsWsEndpoint('random log line')).toBeNull();
    });

    test('parses loopback DevTools ws endpoint across split and fragmented chunks', () => {
      const chunk1 = 'Some previous Chromium noise\nDevTools listening ';
      const chunk2 = 'on ws://127.0.0.1:49152/devtools/browser/abc-split-def\nMore noise';
      expect(parseDevToolsWsEndpoint(chunk1)).toBeNull();
      const combined = chunk1 + chunk2;
      expect(parseDevToolsWsEndpoint(combined)).toBe('ws://127.0.0.1:49152/devtools/browser/abc-split-def');
    });

    test('refuses non-loopback DevTools endpoints for security', () => {
      const remoteEndpoint = 'DevTools listening on ws://0.0.0.0:9222/devtools/browser/abc';
      expect(() => parseDevToolsWsEndpoint(remoteEndpoint)).toThrow('Refusing non-loopback DevTools endpoint');

      const hostnameEndpoint = 'DevTools listening on ws://localhost:9222/devtools/browser/abc';
      expect(() => parseDevToolsWsEndpoint(hostnameEndpoint)).toThrow('Refusing non-loopback DevTools endpoint');
    });

    test('builds Windows Chromium arguments with explicit 127.0.0.1 address and protects against overrides', () => {
      const args = buildWindowsChromiumArgs({
        profileDir: 'C:\\Users\\User\\AppData\\Local\\Temp\\profile-1',
        headless: true,
        extraArgs: ['--remote-debugging-address=0.0.0.0', '--user-data-dir=C:\\evil', '--custom-flag=true'],
      });

      expect(args).toContain('--remote-debugging-address=127.0.0.1');
      expect(args).not.toContain('--remote-debugging-address=0.0.0.0');
      expect(args).toContain('--remote-debugging-port=0');
      expect(args).toContain('--user-data-dir=C:\\Users\\User\\AppData\\Local\\Temp\\profile-1');
      expect(args).not.toContain('--user-data-dir=C:\\evil');
      expect(args).toContain('--custom-flag=true');
      expect(args).toContain('--headless');
      expect(args).toContain('about:blank');
    });

    test('waitForDevToolsWsEndpoint parses endpoint across emitted stderr chunks and cleans up listeners', async () => {
      const { EventEmitter } = await import('node:events');
      const proc = new EventEmitter() as any;
      const stderr = new EventEmitter();
      proc.stderr = stderr;

      const waitPromise = waitForDevToolsWsEndpoint(proc, { timeoutMs: 1000 });

      expect(stderr.listenerCount('data')).toBe(1);
      expect(proc.listenerCount('error')).toBe(1);
      expect(proc.listenerCount('exit')).toBe(1);

      stderr.emit('data', Buffer.from('Chrome startup noise...\nDevTools listening '));
      stderr.emit('data', Buffer.from('on ws://127.0.0.1:51234/devtools/browser/abc-stream-def\n'));

      const endpoint = await waitPromise;
      expect(endpoint).toBe('ws://127.0.0.1:51234/devtools/browser/abc-stream-def');

      expect(stderr.listenerCount('data')).toBe(0);
      expect(proc.listenerCount('error')).toBe(0);
      expect(proc.listenerCount('exit')).toBe(0);
    });

    test('waitForDevToolsWsEndpoint removes listeners and rejects on timeout', async () => {
      const { EventEmitter } = await import('node:events');
      const proc = new EventEmitter() as any;
      const stderr = new EventEmitter();
      proc.stderr = stderr;

      const waitPromise = waitForDevToolsWsEndpoint(proc, { timeoutMs: 50 });

      await expect(waitPromise).rejects.toThrow('Timeout waiting for Chromium DevTools endpoint');
      expect(stderr.listenerCount('data')).toBe(0);
      expect(proc.listenerCount('error')).toBe(0);
      expect(proc.listenerCount('exit')).toBe(0);
    });

    test('waitForDevToolsWsEndpoint removes listeners and rejects on process error event', async () => {
      const { EventEmitter } = await import('node:events');
      const proc = new EventEmitter() as any;
      const stderr = new EventEmitter();
      proc.stderr = stderr;

      const waitPromise = waitForDevToolsWsEndpoint(proc, { timeoutMs: 1000 });
      proc.emit('error', new Error('Simulated binary spawn error'));

      await expect(waitPromise).rejects.toThrow('Failed to spawn Chromium: Simulated binary spawn error');
      expect(stderr.listenerCount('data')).toBe(0);
      expect(proc.listenerCount('error')).toBe(0);
      expect(proc.listenerCount('exit')).toBe(0);
    });

    test('waitForDevToolsWsEndpoint removes listeners and rejects on premature exit event', async () => {
      const { EventEmitter } = await import('node:events');
      const proc = new EventEmitter() as any;
      const stderr = new EventEmitter();
      proc.stderr = stderr;

      const waitPromise = waitForDevToolsWsEndpoint(proc, { timeoutMs: 1000 });
      proc.emit('exit', 1, null);

      await expect(waitPromise).rejects.toThrow('Chromium exited prematurely (code=1, signal=null)');
      expect(stderr.listenerCount('data')).toBe(0);
      expect(proc.listenerCount('error')).toBe(0);
      expect(proc.listenerCount('exit')).toBe(0);
    });

    test('waitForDevToolsWsEndpoint trims buffer when stderr exceeds maxBufferBytes', async () => {
      const { EventEmitter } = await import('node:events');
      const proc = new EventEmitter() as any;
      const stderr = new EventEmitter();
      proc.stderr = stderr;

      const waitPromise = waitForDevToolsWsEndpoint(proc, { timeoutMs: 1000, maxBufferBytes: 200 });
      stderr.emit('data', 'A'.repeat(300));
      stderr.emit('data', '\nDevTools listening on ws://127.0.0.1:49999/devtools/browser/trimmed\n');

      const endpoint = await waitPromise;
      expect(endpoint).toBe('ws://127.0.0.1:49999/devtools/browser/trimmed');
      expect(stderr.listenerCount('data')).toBe(0);
    });

    test('Playwright WebSocketTransport in Bun connects, sends/receives messages, forwards headers, and closes cleanly', async () => {
      let receivedHeader = '';
      const server = Bun.serve({
        port: 0,
        fetch(req, server) {
          receivedHeader = req.headers.get('x-custom-cdp-header') ?? '';
          if (server.upgrade(req)) {
            return undefined;
          }
          return new Response('Upgrade failed', { status: 400 });
        },
        websocket: {
          open(ws) {
            ws.send(JSON.stringify({ id: 1, method: 'Target.attachedToTarget', params: { sessionId: 's1' } }));
          },
          message(ws, message) {
            const parsed = JSON.parse(String(message));
            ws.send(JSON.stringify({ id: parsed.id, result: { success: true } }));
          },
          close() {},
        },
      });

      try {
        const wsUrl = `ws://127.0.0.1:${server.port}/devtools/browser`;
        const { resolve } = await import('node:path');
        const transportFilePath = resolve('node_modules/playwright-core/lib/server/transport.js');
        const transportSource = readFileSync(transportFilePath, 'utf8');
        expect(transportSource).toContain('class BunNativeWebSocket');
        expect(transportSource).toContain('new BunNativeWebSocket');

        // @ts-ignore
        const { WebSocketTransport } = await import(transportFilePath);
        const progress = {
          log: () => {},
          time: () => {},
          timeEnd: () => {},
          race: async (promises: Promise<any>[] | Promise<any>) =>
            Promise.race(Array.isArray(promises) ? promises : [promises]),
        };
        const transport = await WebSocketTransport.connect(progress as any, wsUrl, {
          headers: { 'x-custom-cdp-header': 'rustsale-test-value' },
        });

        expect(receivedHeader).toBe('rustsale-test-value');

        const receivedMessages: any[] = [];
        transport.onmessage = (msg: any) => receivedMessages.push(msg);

        // Send a message
        transport.send({ id: 2, method: 'Browser.getVersion', params: {} });

        // Wait for responses
        for (let i = 0; i < 20; i++) {
          if (receivedMessages.length >= 2) break;
          await Bun.sleep(20);
        }

        expect(receivedMessages).toContainEqual({ id: 1, method: 'Target.attachedToTarget', params: { sessionId: 's1' } });
        expect(receivedMessages).toContainEqual({ id: 2, result: { success: true } });

        await transport.closeAndWait();
      } finally {
        server.stop(true);
      }
    });
  });
});

const runtimeSmokeTest = process.env.RUN_CLOAK_BROWSER_SMOKE === '1' ? test : test.skip;

runtimeSmokeTest(
  'smoke downloads, reuses, launches, and cleans CloakBrowser runtime',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'rustsale-cloak-smoke-'));
    const cacheDir = join(root, 'cache');
    const profileDir = join(root, 'profile');
    const screenshotPath = join(root, 'smoke.png');
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response('<!doctype html><title>RustSale Smoke</title><div role="feed">Ready</div>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });
    const runtime = new CloakRuntime({ cacheDir });

    try {
      const initial = await runtime.runtimeStatus();
      expect(initial.installed).toBe(false);

      const downloaded = await runtime.ensureRuntime();
      expect(downloaded.installed).toBe(true);
      expect(downloaded.version).toBe(PINNED_CLOAKBROWSER_BINARY_VERSION);
      expect(downloaded.cacheDir.startsWith(cacheDir)).toBe(true);
      expect(statSync(downloaded.binaryPath).size).toBeGreaterThan(0);

      const reused = await runtime.ensureRuntime();
      expect(reused.binaryPath).toBe(downloaded.binaryPath);
      expect(reused.version).toBe(downloaded.version);

      const url = `http://${server.hostname}:${server.port}/maps`;
      const launched = await runtime.launch({ profileDir, headless: true, startUrl: url });
      expect(launched.launched).toBe(true);
      const evaluated = await runtime.evaluate({
        expression: 'document.querySelector(\'[role="feed"]\')?.textContent',
      });
      expect(evaluated.value).toBe('Ready');
      expect((await runtime.healthCheck()).state).toBe('ready');
      await runtime.screenshot({ path: screenshotPath, fullPage: true });
      expect(existsSync(screenshotPath)).toBe(true);
      expect(statSync(screenshotPath).size).toBeGreaterThan(0);
    } finally {
      await runtime.shutdown();
      server.stop(true);
      await waitForNoLinuxProcess(profileDir);
      rmSync(root, { recursive: true, force: true });
    }
  },
  180_000,
);

// Real compiled-binary check (RS #335): spawn the built sidecar with NDJSON on stdin under
// different display environments. Opt-in: CLOAK_RUNTIME_BIN=<path to compiled cloak-runtime>,
// CLOAKBROWSER_CACHE_DIR=<dir that already holds the pinned Chromium>.
const compiledBin = process.env.CLOAK_RUNTIME_BIN;
const compiledTest = compiledBin && process.platform === 'linux' ? test : test.skip;

async function runCompiledSidecar(
  binary: string,
  extraEnv: Record<string, string>,
  commands: Array<{ command: string; payload: Record<string, unknown> }>,
): Promise<Array<{ id: string; ok: boolean; result?: any; error?: any }>> {
  const home = mkdtempSync(join(tmpdir(), 'rs-mol-cloak-home-'));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin',
    HOME: home,
    CLOAKBROWSER_CACHE_DIR: process.env.CLOAKBROWSER_CACHE_DIR ?? '',
    ...extraEnv,
  };
  const proc = Bun.spawn([binary], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  try {
    const input = commands
      .map((c, i) => JSON.stringify({ id: `r${i}`, command: c.command, payload: c.payload }))
      .join('\n');
    proc.stdin.write(`${input}\n`);
    await proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out
      .split('\n')
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => JSON.parse(l));
  } finally {
    proc.kill();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('compiled cloak-runtime binary display environments (RS #335)', () => {
  for (const [label, extraEnv] of [
    ['no DISPLAY / no WAYLAND_DISPLAY', {}],
    ['DISPLAY=:99 (dead X server)', { DISPLAY: ':99' }],
    ['DISPLAY=:99 + WAYLAND_DISPLAY=wayland-dead', { DISPLAY: ':99', WAYLAND_DISPLAY: 'wayland-dead' }],
  ] as const) {
    compiledTest(
      `headless launch opens a real page: ${label}`,
      async () => {
        const server = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch: () =>
            new Response('<!doctype html><title>Headless OK</title><h1>hi</h1>', {
              headers: { 'content-type': 'text/html; charset=utf-8' },
            }),
        });
        const profileDir = mkdtempSync(join(tmpdir(), 'rs-mol-cloak-profile-'));
        try {
          const responses = await runCompiledSidecar(compiledBin as string, extraEnv, [
            {
              command: 'launch',
              payload: { profileDir, headless: true, startUrl: `http://127.0.0.1:${server.port}/` },
            },
            { command: 'evaluate', payload: { expression: 'document.title' } },
            { command: 'evaluate', payload: { expression: 'String(navigator.webdriver)' } },
            { command: 'shutdown', payload: {} },
          ]);
          expect(responses[0]?.ok).toBe(true);
          expect(responses[1]?.result?.value).toBe('Headless OK');
          expect(responses[2]?.result?.value).toBe('false');
        } finally {
          server.stop(true);
          rmSync(profileDir, { recursive: true, force: true });
        }
      },
      120_000,
    );
  }

  compiledTest(
    'omitted headless defaults to headless and still works without a display',
    async () => {
      const profileDir = mkdtempSync(join(tmpdir(), 'rs-mol-cloak-profile-'));
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('<title>Default</title>', { headers: { 'content-type': 'text/html' } }),
      });
      try {
        const responses = await runCompiledSidecar(compiledBin as string, {}, [
          { command: 'launch', payload: { profileDir, startUrl: `http://127.0.0.1:${server.port}/` } },
          { command: 'shutdown', payload: {} },
        ]);
        expect(responses[0]?.ok).toBe(true);
      } finally {
        server.stop(true);
        rmSync(profileDir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  compiledTest(
    'headed launch without a display returns the typed non-retryable browser_startup error',
    async () => {
      const profileDir = mkdtempSync(join(tmpdir(), 'rs-mol-cloak-profile-'));
      try {
        const responses = await runCompiledSidecar(compiledBin as string, {}, [
          { command: 'launch', payload: { profileDir, headless: false } },
        ]);
        expect(responses[0]?.ok).toBe(false);
        expect(responses[0]?.error?.kind).toBe('browser_startup');
        expect(responses[0]?.error?.retryable).toBe(false);
        expect(responses[0]?.error?.message).toContain('DISPLAY / WAYLAND_DISPLAY');
      } finally {
        rmSync(profileDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe('RS #424: scrape_unit & enrich_email handlers', () => {
  test('dispatches scrape_unit and enrich_email through RuntimeAdapter and preserves blockedUrl', async () => {
    const okScrape = await dispatch(
      {
        id: 'su-1',
        command: 'scrape_unit',
        payload: {
          profileDir: '/tmp/p',
          headless: true,
          unitType: 'keyword_search',
          keyword: 'van tai',
          location: 'TP.HCM',
        },
      },
      runtime({
        scrapeUnit: async (p) => ({
          place_urls: [`https://www.google.com/maps/place/${p.keyword}/data=!1s0x1`],
          reached_end: true,
          raw_listing_count: 1,
          subdivide_recommended: false,
        }),
      }),
    );
    expect(okScrape).toEqual({
      id: 'su-1',
      ok: true,
      result: {
        place_urls: ['https://www.google.com/maps/place/van tai/data=!1s0x1'],
        reached_end: true,
        raw_listing_count: 1,
        subdivide_recommended: false,
      },
    });

    const captchaResp = await dispatch(
      {
        id: 'su-cap',
        command: 'scrape_unit',
        payload: { profileDir: '/tmp/p', unitType: 'keyword_search', keyword: 'van tai' },
      },
      runtime({
        scrapeUnit: async () => {
          throw new RuntimeFault(
            'captcha',
            'Google Maps requested CAPTCHA verification',
            false,
            'https://www.google.com/sorry/index?continue=maps',
          );
        },
      }),
    );
    expect(captchaResp).toEqual({
      id: 'su-cap',
      ok: false,
      error: {
        kind: 'captcha',
        message: 'Google Maps requested CAPTCHA verification',
        retryable: false,
        blockedUrl: 'https://www.google.com/sorry/index?continue=maps',
      },
    });

    const emailResp = await dispatch(
      { id: 'em-1', command: 'enrich_email', payload: { url: 'https://company.test' } },
      runtime({
        enrichEmail: async () => ({
          status: 'found',
          email: 'sales@company.test',
          finalUrl: 'https://company.test/lien-he',
        }),
      }),
    );
    expect(emailResp).toEqual({
      id: 'em-1',
      ok: true,
      result: {
        status: 'found',
        email: 'sales@company.test',
        finalUrl: 'https://company.test/lien-he',
      },
    });
  });

  test('URL builders, grid zoom, coordinate & name cleaning match v3 parity', () => {
    expect(buildSearchUrl('https://www.google.com/maps', 'vận tải', 'TP.HCM')).toBe(
      'https://www.google.com/maps/search/v%E1%BA%ADn%20t%E1%BA%A3i%20TP.HCM/?hl=en',
    );
    expect(buildSearchRegionUrl('https://www.google.com/maps', 'cafe', 10.7769, 106.7009, 14)).toBe(
      'https://www.google.com/maps/search/cafe/@10.776900,106.700900,14z?hl=en',
    );
    expect(radiusToZoom(15_000)).toBe(12);
    expect(radiusToZoom(5_000)).toBe(13);
    expect(radiusToZoom(2_500)).toBe(14);
    expect(radiusToZoom(1_200)).toBe(15);
    expect(radiusToZoom(600)).toBe(16);
    expect(radiusToZoom(300)).toBe(17);
    expect(radiusToZoom(150)).toBe(18);

    const gridTarget = resolveGridCellTarget({
      profileDir: '/tmp/p',
      unitType: 'grid_cell',
      keyword: 'cafe',
      unitPayload: {
        bbox: { lat_min: 10.75, lat_max: 10.79, lng_min: 106.68, lng_max: 106.72 },
        center_lat: 10.77,
        center_lng: 106.7,
        radius_m: 3100,
      },
    });
    expect(gridTarget).toEqual({ lat: 10.77, lng: 106.7, zoom: 14 });

    const url = 'https://www.google.com/maps/place/Van+Tai/@10.7,106.6,14z/data=!1s0xabc123!8m2!3d10.7769!4d106.7009?hl=en';
    expect(canonicalizePlaceUrl(url)).toBe(
      'https://www.google.com/maps/place/Van+Tai/@10.7,106.6,14z/data=!1s0xabc123!8m2!3d10.7769!4d106.7009',
    );
    expect(placeIdFromUrl(url)).toBe('0xabc123');
    expect(coordinatesFromUrl(url)).toEqual({ latitude: 10.7769, longitude: 106.7009 });
    expect(cleanPlaceName('\uE55F Phúc Long   Coffee & Tea')).toBe('Phúc Long Coffee & Tea');
    expect(cleanPlaceName('r ê u . c o f f e e')).toBe('rêu.coffee');
  });

  test('scrapeUnitOnPage surfaces captcha, consent_required, and rate_limited with blockedUrl', async () => {
    const fakePage = {} as never;
    for (const [state, expectedRetryable] of [
      ['captcha', false],
      ['consent_required', false],
      ['rate_limited', true],
    ] as const) {
      let caught: unknown;
      try {
        await scrapeUnitOnPage(
          fakePage,
          {
            profileDir: '/tmp/p',
            unitType: 'keyword_search',
            keyword: 'van tai',
            location: 'TP.HCM',
            baseUrl: 'http://127.0.0.1:19999/maps',
          },
          async (url) => ({ url, title: 'Blocked' }),
          async () => ({ state, url: 'http://127.0.0.1:19999/sorry/index', title: 'Blocked' }),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RuntimeFault);
      const fault = caught as RuntimeFault;
      expect(fault.kind).toBe(state);
      expect(fault.retryable).toBe(expectedRetryable);
      expect(fault.blockedUrl).toBe('http://127.0.0.1:19999/sorry/index');
    }
  });

  test('enrichEmailFromWebsite SSRF guard blocks loopback, RFC1918, metadata, and IPv6 private destinations', async () => {
    for (const badIp of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      'fc00::1',
      'fe80::1',
    ]) {
      expect(isDisallowedIp(badIp)).toBe(true);
    }
    expect(isDisallowedIp('93.184.216.34')).toBe(false);
    expect(isDisallowedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

    for (const forbiddenUrl of [
      'http://127.0.0.1:8080/',
      'http://localhost/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
      'http://192.168.1.10/',
      'http://[::1]/',
      'file:///etc/passwd',
      'https://user:pass@company.test/',
    ]) {
      await expect(enrichEmailFromWebsite({ url: forbiddenUrl })).rejects.toMatchObject({
        kind: 'invalid_input',
        retryable: false,
      });
    }

    // DNS rebinding to metadata IP must also be rejected before fetch is ever called
    let fetchCalled = false;
    await expect(
      enrichEmailFromWebsite(
        { url: 'https://rebind.company.test/' },
        {
          dnsLookup: async () => ['169.254.169.254'],
          fetchFn: async () => {
            fetchCalled = true;
            return new Response('should not run');
          },
        },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_input', retryable: false });
    expect(fetchCalled).toBe(false);
  });

  test('enrichEmailFromWebsite extracts mailto/visible emails, follows same-site contact link, and enforces body/redirect caps', async () => {
    expect(normalizeEmail('Sales@Site.Test')).toBe('sales@site.test');
    expect(normalizeEmail('logo@2x.png')).toBeNull();
    expect(normalizeEmail('noreply@site.test')).toBeNull();
    expect(normalizeEmail('test@example.com')).toBeNull();
    expect(
      extractPrimaryEmail(
        '<html><script>const x="hidden@site.test";</script><body><a href="mailto:info%40site.test?subject=hi">Mail</a></body></html>',
      ),
    ).toBe('info@site.test');

    const pages: Record<string, Response> = {
      'https://site.test/robots.txt': new Response('User-agent: *\nAllow: /\n', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
      'https://site.test/': new Response(
        '<html><body><h1>Van Tai</h1><a href="/lien-he">Lien he</a></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      ),
      'https://site.test/lien-he': new Response(
        '<html><body>Contact us at contact@site.test or logo@2x.png</body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      ),
    };

    const res = await enrichEmailFromWebsite(
      { url: 'https://site.test/' },
      {
        dnsLookup: async () => ['93.184.216.34'],
        // The fetch target carries the checked address; the site name travels in the Host header.
        fetchFn: async (input, init) =>
          pages[input.replace('93.184.216.34', (init.headers as Record<string, string>).host)] ??
          new Response('Not found', { status: 404 }),
      },
    );
    expect(res).toEqual({
      status: 'found',
      email: 'contact@site.test',
      finalUrl: 'https://site.test/lien-he',
    });

    // Cross-domain redirect must be blocked
    await expect(
      enrichEmailFromWebsite(
        { url: 'https://site.test/' },
        {
          dnsLookup: async () => ['93.184.216.34'],
          fetchFn: async (input) => {
            if (input.endsWith('/robots.txt')) return new Response('', { status: 404 });
            return new Response(null, {
              status: 302,
              headers: { location: 'https://evil.otherdomain.com/steal' },
            });
          },
        },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_input', retryable: false });

    // Oversized body must be blocked
    await expect(
      enrichEmailFromWebsite(
        { url: 'https://site.test/', maxBodyBytes: 1024 },
        {
          dnsLookup: async () => ['93.184.216.34'],
          fetchFn: async (input) => {
            if (input.endsWith('/robots.txt')) return new Response('', { status: 404 });
            return new Response('a'.repeat(4096), {
              status: 200,
              headers: { 'content-type': 'text/html' },
            });
          },
        },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_response', retryable: false });
  });
});

// RS #585: "Nhà hát Lớn Hà Nội" failed twice with selector_changed "result feed is
// missing after the page reported ready". A search page reported `ready` from a
// non-empty [role="main"] h1 (the results heading / a place title) plus map chrome
// buttons alone. That shell exists before `div[role="feed"]` mounts, so the probe
// handed an unmounted page to scrollFeed, which threw on its first observation.
describe('result feed readiness on search pages (RS #585)', () => {
  const FIXTURE_BASE = 'http://127.0.0.1:19999/maps';
  const SEARCH_URL = `${FIXTURE_BASE}/search/nha+hat+lon+ha+noi`;
  const SHELL =
    '<input id="searchboxinput" name="q" value="Nhà hát Lớn Hà Nội">' +
    '<div role="main"><h1 class="sr-only">Results</h1><button aria-label="Zoom in">+</button></div>';
  const placeLink = (slug: string) =>
    `<a href="${FIXTURE_BASE}/place/${slug}/data=!4m7!3m6!1s0x${slug}!8m2!3d21.02!4d105.85">${slug}</a>`;
  const FEED = `<div role="feed">${placeLink('Opera_House')}${placeLink('Opera_Cafe')}${placeLink('Opera_Hotel')}<p>You've reached the end of the list.</p></div>`;
  const payload = {
    profileDir: '/tmp/p',
    unitType: 'keyword_search',
    keyword: 'Nhà hát Lớn',
    location: 'Hà Nội',
    baseUrl: FIXTURE_BASE,
  } as const;
  const navigate = async (url: string) => ({ url, title: 'Google Maps' });

  test('classifier: a results heading without a mounted feed is not ready on a search URL', () => {
    const headingOnly = {
      url: 'https://www.google.com/maps/search/nha+hat+lon+ha+noi',
      hasSearchBox: true,
      hasPlaceHeading: true,
      bodyText: 'Results',
    };
    expect(classifyGoogleMapsPageState(headingOnly)).not.toBe('ready');
    // Place links without a feed container is real drift, still reported.
    expect(classifyGoogleMapsPageState({ ...headingOnly, hasPlaceLinks: true })).toBe(
      'selector_changed',
    );
    // A single place card on a search URL is a single result, not a feed.
    expect(classifyGoogleMapsPageState({ ...headingOnly, hasPlaceDetail: true })).toBe(
      'empty_or_single_result',
    );
    // A place page keeps its heading signal, and a mounted feed is always ready.
    expect(
      classifyGoogleMapsPageState({
        url: 'https://www.google.com/maps/place/Cafe+Sam',
        hasPlaceHeading: true,
      }),
    ).toBe('ready');
    expect(classifyGoogleMapsPageState({ ...headingOnly, hasFeed: true })).toBe('ready');
  });

  test('feed mounting after the shell yields the listing instead of selector_changed', async () => {
    const result = (await withFixturePage(SHELL, SEARCH_URL, async (page) => {
      const doc = (globalThis as unknown as { document: Document }).document;
      setTimeout(() => doc.body.insertAdjacentHTML('beforeend', FEED), 80);
      return scrapeUnitOnPage(page, payload as never, navigate);
    })) as unknown as { place_urls: string[]; raw_listing_count: number };
    expect(result.place_urls).toHaveLength(3);
    expect(result.raw_listing_count).toBe(3);
  });

  test('a feed that re-renders during scrolling does not fail the unit', async () => {
    const result = (await withFixturePage(SHELL + FEED, SEARCH_URL, async (page) => {
      const doc = (globalThis as unknown as { document: Document }).document;
      const feed = doc.querySelector('div[role="feed"]') as Element;
      const parent = feed.parentElement as Element;
      feed.remove();
      setTimeout(() => parent.appendChild(feed), 70);
      return scrapeUnitOnPage(page, payload as never, navigate);
    })) as unknown as { place_urls: string[] };
    expect(result.place_urls).toHaveLength(3);
  });

  test('one place card on a search URL (heading + map chrome, no feed) extracts one place', async () => {
    const html =
      '<input id="searchboxinput" name="q" value="Nhà hát Lớn Hà Nội">' +
      '<div role="main"><h1>Nhà hát Lớn Hà Nội</h1><button aria-label="Zoom in">+</button>' +
      '<button data-item-id="address" aria-label="Address: 1 Tràng Tiền">1 Tràng Tiền</button>' +
      '<button data-item-id="phone:tel:0900000113" aria-label="Phone">0900 000 113</button></div>' +
      `<meta property="og:url" content="${FIXTURE_BASE}/place/Opera/data=!4m7!3m6!1s0xopera!8m2!3d21.0243!4d105.8575">`;
    const result = (await withFixturePage(html, SEARCH_URL, (page) =>
      scrapeUnitOnPage(page, payload as never, navigate),
    )) as unknown as { places: Array<{ name: string }>; raw_listing_count: number };
    expect(result.raw_listing_count).toBe(1);
    expect(result.places[0]?.name).toBe('Nhà hát Lớn Hà Nội');
  });

  test('a feed that never mounts still reports selector_changed (drift is not swallowed)', async () => {
    let caught: unknown;
    try {
      await withFixturePage(
        `${SHELL}<div class="results">${placeLink('Opera_House')}</div>`,
        SEARCH_URL,
        (page) => scrapeUnitOnPage(page, payload as never, navigate),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RuntimeFault);
    expect((caught as RuntimeFault).kind).toBe('selector_changed');
  });
});

// RS #587: "Nhà hát Lớn Hà Nội" on 0.1.0-56 finished `completed` with 0 results and no
// error. Two page states reached that silent zero without any evidence of an empty
// result: (a) a search shell (search box, maybe a "Results" heading) that never mounts
// a feed, and (b) a feed that is mounted but still has no place links when the first
// stable-height observations are taken. A real empty result carries copy in the panel.
describe('silent 0 results are not reported as completed (RS #587)', () => {
  const FIXTURE_BASE = 'http://127.0.0.1:19999/maps';
  const SEARCH_URL = `${FIXTURE_BASE}/search/nha+hat+lon+ha+noi`;
  const SEARCH_BOX = '<input id="searchboxinput" name="q" value="Nhà hát Lớn Hà Nội">';
  const HEADING_SHELL = `${SEARCH_BOX}<div role="main"><h1 class="sr-only">Results</h1><button aria-label="Zoom in">+</button></div>`;
  const placeLink = (slug: string) =>
    `<a href="${FIXTURE_BASE}/place/${slug}/data=!4m7!3m6!1s0x${slug}!8m2!3d21.02!4d105.85">${slug}</a>`;
  const payload = {
    profileDir: '/tmp/p',
    unitType: 'keyword_search',
    keyword: 'Nhà hát Lớn',
    location: 'Hà Nội',
    baseUrl: FIXTURE_BASE,
  } as const;
  const navigate = async (url: string) => ({ url, title: 'Google Maps' });
  const run = (html: string, mutate?: (doc: Document) => void) =>
    withFixturePage(html, SEARCH_URL, async (page) => {
      if (mutate) mutate((globalThis as unknown as { document: Document }).document);
      return scrapeUnitOnPage(page, payload as never, navigate);
    });
  const rejection = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    return undefined;
  };
  const captureStderr = async <T,>(fn: () => Promise<T>) => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      return { value: await fn(), lines };
    } finally {
      console.error = original;
    }
  };

  test('classifier: shell with no feed, no links and no empty-result copy is feed_not_found', () => {
    const shell = {
      url: 'https://www.google.com/maps/search/nha+hat+lon+ha+noi',
      hasSearchBox: true,
      hasPlaceHeading: true,
      bodyText: 'Results',
    };
    expect(classifyGoogleMapsPageState(shell)).toBe('feed_not_found');
    expect(classifyGoogleMapsPageState({ ...shell, hasPlaceHeading: false })).toBe('feed_not_found');
    // A known phrase is the only copy that makes it a 0-result search (RS #631).
    expect(classifyGoogleMapsPageState({ ...shell, bodyText: '検索結果はありません' })).toBe(
      'empty_results',
    );
  });

  test('a search shell that never mounts a feed fails with feed_not_found, not completed 0', async () => {
    const caught = await rejection(run(HEADING_SHELL));
    expect(caught).toBeInstanceOf(RuntimeFault);
    expect((caught as RuntimeFault).kind).toBe('feed_not_found');
    expect((caught as RuntimeFault).retryable).toBe(true);
  });

  test('a search shell whose only text echoes the query is not an empty result', async () => {
    const caught = await rejection(run(`${SEARCH_BOX}<div role="main"><p>Nhà hát Lớn Hà Nội</p></div>`));
    expect((caught as RuntimeFault | undefined)?.kind).toBe('feed_not_found');
  });

  test('a non-EN/VI empty panel message still completes with 0 places', async () => {
    const result = (await run(
      `${SEARCH_BOX}<div role="main"><p>検索結果はありません</p></div>`,
    )) as unknown as { place_urls: string[]; raw_listing_count: number };
    expect(result.place_urls).toEqual([]);
    expect(result.raw_listing_count).toBe(0);
  });

  test('a mounted feed that stays empty fails with feed_not_found, not completed 0', async () => {
    const caught = await rejection(run(`${HEADING_SHELL}<div role="feed"></div>`));
    expect(caught).toBeInstanceOf(RuntimeFault);
    expect((caught as RuntimeFault).kind).toBe('feed_not_found');
  });

  test('a feed skeleton that fills with places shortly after mounting returns them', async () => {
    const result = (await run(`${HEADING_SHELL}<div role="feed"></div>`, (doc) => {
      setTimeout(() => {
        (doc.querySelector('div[role="feed"]') as Element).innerHTML =
          placeLink('Opera_House') + placeLink('Opera_Cafe') + '<p>You\'ve reached the end of the list.</p>';
      }, 120);
    })) as unknown as { place_urls: string[]; raw_listing_count: number };
    expect(result.place_urls).toHaveLength(2);
    expect(result.raw_listing_count).toBe(2);
  });

  const withDiagEnv = async <T,>(value: string | undefined, fn: () => Promise<T>) => {
    const previous = process.env.RSALE_GMAPS_DIAG;
    if (value === undefined) delete process.env.RSALE_GMAPS_DIAG;
    else process.env.RSALE_GMAPS_DIAG = value;
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.RSALE_GMAPS_DIAG;
      else process.env.RSALE_GMAPS_DIAG = previous;
    }
  };

  // B1: the Rul worker keeps only the first ~1000 bytes of sidecar stderr as the crash
  // reason and forwards none of it, so the sidecar must stay silent on stderr by default.
  test('B1: no diagnostics reach stderr by default, on failure or success', async () => {
    await withDiagEnv(undefined, async () => {
      const failed = await captureStderr(() =>
        rejection(run(`${HEADING_SHELL}<p>SECRET-PAGE-COPY 0900000567</p>`)),
      );
      expect((failed.value as RuntimeFault).kind).toBe('feed_not_found');
      expect(failed.lines.filter((line) => line.includes('[gmaps-diag]'))).toEqual([]);
      const ok = await captureStderr(() =>
        run(`${HEADING_SHELL}<div role="feed">${placeLink('Opera_House')}<p>You've reached the end of the list.</p></div>`),
      );
      expect(ok.lines).toEqual([]);
    });
  });

  test('B1: opt-in RSALE_GMAPS_DIAG=1 prints bounded diagnostic lines without page content', async () => {
    await withDiagEnv('1', async () => {
      const { value, lines } = await captureStderr(() =>
        rejection(run(`${HEADING_SHELL}<p>SECRET-PAGE-COPY 0900000567</p>`)),
      );
      expect((value as RuntimeFault).kind).toBe('feed_not_found');
      const diag = lines.filter((line) => line.includes('[gmaps-diag]'));
      expect(diag.length).toBeGreaterThan(0);
      expect(diag.length).toBeLessThanOrEqual(10);
      const last = diag[diag.length - 1];
      expect(JSON.parse(last.slice(last.indexOf('{')))).toMatchObject({
        phase: 'ready_probe',
        outcome: 'feed_not_found',
        reason: 'search_shell_without_feed_or_empty_copy',
        urlKind: 'search',
        feeds: 0,
        placeLinks: 0,
        headings: 1,
      });
      const all = lines.join('\n');
      for (const secret of ['SECRET-PAGE-COPY', '0900000567', 'nha+hat', 'Nhà hát']) {
        expect(all).not.toContain(secret);
      }
    });
  });

  test('B1: the feed_not_found message carries a compact diagnostic summary for last_error', async () => {
    const caught = (await rejection(
      run(`${HEADING_SHELL}<p>SECRET-PAGE-COPY 0900000567</p>`),
    )) as RuntimeFault;
    expect(caught.kind).toBe('feed_not_found');
    expect(caught.message).toContain('(diag ');
    for (const field of [
      'state=feed_not_found',
      'reason=search_shell_without_feed_or_empty_copy',
      'urlKind=search',
      'feeds=0',
      'placeLinks=0',
      'headings=1',
    ]) {
      expect(caught.message).toContain(field);
    }
    expect(caught.message).toMatch(/polls=\d+ waitedMs=\d+/);
    expect(Buffer.byteLength(caught.message)).toBeLessThan(500);
    for (const secret of ['SECRET-PAGE-COPY', '0900000567', 'nha+hat', 'Nhà hát', 'http', '127.0.0.1']) {
      expect(caught.message).not.toContain(secret);
    }
  });

  test('B1: an empty mounted feed also reports a diagnostic summary in the message', async () => {
    const caught = (await rejection(run(`${HEADING_SHELL}<div role="feed"></div>`))) as RuntimeFault;
    expect(caught.kind).toBe('feed_not_found');
    expect(caught.message).toContain('reason=feed_mounted_without_places');
    expect(caught.message).toContain('feeds=1');
    expect(caught.message).toContain('placeLinks=0');
    expect(caught.message).toContain('headings=1');
    expect(Buffer.byteLength(caught.message)).toBeLessThan(500);
  });

  test('B1: the crash reason stays first on stderr; a failing unit writes nothing before it', async () => {
    // Mirrors the worker: the first ~1000 bytes of stderr become last_error_message on a crash.
    await withDiagEnv(undefined, async () => {
      const { lines } = await captureStderr(async () => {
        await rejection(run(`${HEADING_SHELL}`));
        await rejection(run(`${HEADING_SHELL}<div role="feed"></div>`));
        console.error('boom: fatal chromium crash');
      });
      expect(lines[0]).toBe('boom: fatal chromium crash');
      expect(Buffer.byteLength(lines.join('\n'))).toBeLessThan(1000);
    });
  });

  // RS #631 N1: text in the results panel is not evidence of an empty result by itself.
  test.each([
    ['foreign heading', '<div>Ergebnisse</div>'],
    ['sponsored label', '<span>Sponsored</span>'],
    ['results-for line', '<span>Results for Nhà hát Lớn Hà Nội</span>'],
  ])('RS #631 N1: shell with only a %s is feed_not_found, not completed 0', async (_label, inner) => {
    const caught = await rejection(run(`${SEARCH_BOX}<div role="main">${inner}</div>`));
    expect((caught as RuntimeFault | undefined)?.kind).toBe('feed_not_found');
  });

  // RS #631 N2: a recognised empty-result message inside a mounted feed is a real 0.
  test.each([
    ['EN', 'No results found'],
    ['VI', 'Không tìm thấy kết quả nào'],
    ['curly apostrophe', 'Google Maps can’t find van tai'],
  ])('RS #631 N2: mounted feed with 0 places and an empty message (%s) completes with 0', async (_label, copy) => {
    const result = (await run(
      `${HEADING_SHELL}<div role="feed"><p>${copy}</p></div>`,
    )) as unknown as { place_urls: string[]; raw_listing_count: number; reached_end: boolean };
    expect(result.place_urls).toEqual([]);
    expect(result.raw_listing_count).toBe(0);
    expect(result.reached_end).toBe(true);
  });

  test('RS #631: a curly-apostrophe empty message outside a feed completes with 0', async () => {
    const result = (await run(
      `${SEARCH_BOX}<div role="main"><p>Google Maps can’t find van tai</p></div>`,
    )) as unknown as { raw_listing_count: number };
    expect(result.raw_listing_count).toBe(0);
  });

  test('RS #631: an empty message does not cut short a feed that is still loading', async () => {
    const result = (await run(
      `${HEADING_SHELL}<div role="feed"><p>No results found</p><div role="progressbar"></div></div>`,
      (doc) => {
        setTimeout(() => {
          (doc.querySelector('div[role="feed"]') as Element).innerHTML =
            placeLink('Opera_House') + "<p>You've reached the end of the list.</p>";
        }, 120);
      },
    )) as unknown as { place_urls: string[] };
    expect(result.place_urls).toHaveLength(1);
  });

  // RS #638: card text is never an empty-result message.
  const lateLink = (doc: Document) => {
    setTimeout(() => {
      (doc.querySelector('div[role="feed"]') as Element).innerHTML =
        placeLink('Cannot_Find_Bar') + "<p>You've reached the end of the list.</p>";
    }, 120);
  };

  test.each([
    ['bare card', '<div><div>Cannot Find Bar</div></div>'],
    ['article card', '<div role="article" aria-label="Cannot Find Bar"><div>Cannot Find Bar</div></div>'],
    ['bare card named like the message', '<div><div>No Results Found Bar</div></div>'],
  ])('RS #638: a %s whose link appears late is scraped, not completed 0', async (_label, card) => {
    const result = (await run(`${HEADING_SHELL}<div role="feed">${card}</div>`, lateLink)) as unknown as {
      place_urls: string[];
    };
    expect(result.place_urls).toHaveLength(1);
  });

  test.each([
    ['bare review', "<div><span>Quán A</span><span>We couldn't find parking nearby</span></div>"],
    ['review only', "<div><span>We couldn't find parking nearby</span></div>"],
    ['VI review', '<div><span>Chúng tôi không tìm thấy chỗ đỗ xe</span></div>'],
    ['article review', '<div role="article"><span>No results found</span></div>'],
    ['unrecognised link', '<a href="/maps/preview/x">No results found</a>'],
    ['card beside a message', '<p>No results found</p><div role="article">Quán A</div>'],
  ])('RS #638: a feed holding a card without a place link (%s) is feed_not_found', async (_label, card) => {
    const caught = await rejection(run(`${HEADING_SHELL}<div role="feed">${card}</div>`));
    expect((caught as RuntimeFault | undefined)?.kind).toBe('feed_not_found');
  });

  test.each([
    ['EN with spelling hint', "<div>Google Maps can't find van tai</div><div>Make sure your search is spelled correctly. Try adding a city, state, or zip code.</div>"],
    ['VI Maps sentence', '<div>Google Maps không thể tìm thấy van tai</div>'],
    ['JA', '<div>検索結果はありません。</div>'],
    ['TH', '<div>ไม่พบผลลัพธ์</div>'],
  ])('RS #638: a genuine empty message in a feed (%s) still completes with 0', async (_label, inner) => {
    const result = (await run(`${HEADING_SHELL}<div role="feed">${inner}</div>`)) as unknown as {
      raw_listing_count: number;
      reached_end: boolean;
    };
    expect(result.raw_listing_count).toBe(0);
    expect(result.reached_end).toBe(true);
  });
});

// RS #640: without a feed, a 0-result unit needs the whole results panel to be a Maps
// message, seen on repeated observations. Text somewhere on the page proves nothing.
describe('empty results without a feed (RS #640)', () => {
  const FIXTURE_BASE = 'http://127.0.0.1:19999/maps';
  const SEARCH_URL = `${FIXTURE_BASE}/search/van+tai`;
  const SEARCH_BOX = '<input id="searchboxinput" name="q" value="van tai">';
  const panel = (inner: string) => `${SEARCH_BOX}<div role="main">${inner}</div>`;
  const placeLink = (slug: string) =>
    `<a href="${FIXTURE_BASE}/place/${slug}/data=!4m7!3m6!1s0x${slug}!8m2!3d21.02!4d105.85">${slug}</a>`;
  const payload = {
    profileDir: '/tmp/p',
    unitType: 'keyword_search',
    keyword: 'van tai',
    baseUrl: FIXTURE_BASE,
  } as const;

  /** Scrape a fixture, optionally changing the page before the n-th readiness probe. */
  const scrape = async (
    html: string,
    options: { url?: string; beforeProbe?: number; change?: (doc: Document) => void } = {},
  ) => {
    const url = options.url ?? SEARCH_URL;
    let probes = 0;
    let value: { place_urls?: string[]; raw_listing_count: number } | undefined;
    let fault: RuntimeFault | undefined;
    await withFixturePage(html, url, async (page) => {
      try {
        value = (await scrapeUnitOnPage(
          page,
          payload as never,
          async () => ({ url, title: 'Google Maps' }),
          async (p) => {
            probes += 1;
            if (probes === options.beforeProbe) {
              options.change?.((globalThis as unknown as { document: Document }).document);
            }
            return inspectGoogleMapsPage(p);
          },
        )) as never;
      } catch (err) {
        fault = err as RuntimeFault;
      }
    });
    return { value, fault, probes };
  };
  const mountFeed = (doc: Document) => {
    const feed = doc.createElement('div');
    feed.setAttribute('role', 'feed');
    feed.innerHTML = `${placeLink('Late_Place')}<p>You've reached the end of the list.</p>`;
    doc.body.append(feed);
  };

  test('a place name shown before the feed mounts is not an empty result', async () => {
    const { value } = await scrape(panel('<div>Cannot Find Bar</div>'), { beforeProbe: 3, change: mountFeed });
    expect(value?.place_urls).toHaveLength(1);
  });

  test('an ad that reads "Cannot find a plumber?" is not an empty result', async () => {
    const { value, fault } = await scrape(panel('<div>Cannot find a plumber?</div>'));
    expect(value).toBeUndefined();
    expect(fault?.kind).toBe('feed_not_found');
    expect(fault?.retryable).toBe(true);
  });

  test.each([
    ['a review', "<div>We couldn't find parking</div>"],
    ['the exact Maps message', '<div>No results found</div>'],
  ])('a page with place links and %s is never reported as empty', async (_label, inner) => {
    const { value, fault } = await scrape(`${panel(inner)}${placeLink('X1')}`);
    expect(value).toBeUndefined();
    expect(fault?.kind).toBe('selector_changed');
  });

  test.each([
    ['a card beside the message', '<p>No results found</p><div role="article">Quán A</div>'],
    ['a message still loading', '<p>No results found</p><div role="progressbar"></div>'],
  ])('%s is not an empty result', async (_label, inner) => {
    const { value, fault } = await scrape(panel(inner));
    expect(value).toBeUndefined();
    expect(fault?.kind).toBe('feed_not_found');
  });

  test('a message replaced by a feed after two observations returns the places', async () => {
    const { value } = await scrape(panel('<p>No results found</p>'), { beforeProbe: 3, change: mountFeed });
    expect(value?.place_urls).toHaveLength(1);
  });

  test.each([
    ['EN with hint', "<div>Google Maps can't find van tai</div><div>Make sure your search is spelled correctly.</div>"],
    ['VI', '<div>Google Maps không thể tìm thấy van tai</div>'],
    ['VI short with "Hãy" hint', '<div>Không tìm thấy kết quả</div><div>Hãy đảm bảo rằng tất cả các từ đều đúng chính tả.</div>'],
  ])('a genuine empty panel (%s) completes with 0 after repeated observations', async (_label, inner) => {
    const { value, probes } = await scrape(panel(inner));
    expect(value?.raw_listing_count).toBe(0);
    expect(probes).toBeGreaterThanOrEqual(3);
  });

  test('a search redirected to a place URL is not emptied by unrelated text', async () => {
    const { value, fault } = await scrape(panel("<div>We couldn't find parking</div>"), {
      url: `${FIXTURE_BASE}/place/Cafe+Sam`,
    });
    expect(value).toBeUndefined();
    expect(fault?.retryable).toBe(true);
  });
});

// RS #640: the real empty page carries a "search Google instead" link and an "add a
// missing place" button. Fixtures are captured from Google Maps.
describe('real empty search page (RS #640)', () => {
  const FIXTURE_BASE = 'http://127.0.0.1:19999/maps';
  const SEARCH_URL = `${FIXTURE_BASE}/search/zzqxkwv`;
  const SEARCH_BOX = '<input id="searchboxinput" name="q" value="zzqxkwv">';
  const fixture = (name: string) =>
    readFileSync(new URL(`./test-fixtures/${name}.html`, import.meta.url), 'utf8');

  const scrape = async (html: string) => {
    let value: { place_urls: string[]; raw_listing_count: number } | undefined;
    let fault: RuntimeFault | undefined;
    await withFixturePage(SEARCH_BOX + html, SEARCH_URL, async (page) => {
      try {
        value = (await scrapeUnitOnPage(
          page,
          {
            profileDir: '/tmp/p',
            unitType: 'keyword_search',
            keyword: 'zzqxkwv',
            baseUrl: FIXTURE_BASE,
          } as never,
          async () => ({ url: SEARCH_URL, title: 'Google Maps' }),
          inspectGoogleMapsPage,
        )) as never;
      } catch (err) {
        fault = err as RuntimeFault;
      }
    });
    return { value, fault };
  };

  test.each(['maps-empty-en', 'maps-empty-vi'])('%s completes with 0', async (name) => {
    const { value, fault } = await scrape(fixture(name));
    expect(fault).toBeUndefined();
    expect(value?.raw_listing_count).toBe(0);
    expect(value?.place_urls).toEqual([]);
  });

  const en = () => fixture('maps-empty-en');
  test.each([
    ['an unknown link label', () => en().replace('Try Google Search instead', 'Visit our sponsor')],
    ['a link outside /search', () => en().replace('href="/search?', 'href="/url?')],
    ['an external link', () => en().replace('href="/search?', 'href="https://ads.example/search?')],
    ['a protocol-relative link', () => en().replace('href="/search?', 'href="//ads.example/search?')],
    ['a second link', () => en().replace('<button', '<a href="/ad">Ad</a><button')],
    ['a card', () => en().replace('<button', '<div role="article">Quán A</div><button')],
    ['unrelated text', () => en().replace("Google Maps can't find", 'Cannot find a plumber? Ask')],
  ])('the empty page with %s is not an empty result', async (_label, html) => {
    const { value, fault } = await scrape(html());
    expect(value).toBeUndefined();
    expect(fault?.kind).toBe('feed_not_found');
  });

  // RS #677: places under a partial-match notice are not results for the query.
  test.each(['maps-partial-match-en', 'maps-partial-match-vi'])('%s completes with 0', async (name) => {
    const { value, fault } = await scrape(fixture(name));
    expect(fault).toBeUndefined();
    expect(value).toMatchObject({ place_urls: [], raw_listing_count: 0, reached_end: true });
  });

  const partial = () => fixture('maps-partial-match-en');
  const card = (name: string) =>
    `<div role="article"><a href="https://www.google.com/maps/place/${name}/data=!4m2">${name}</a></div>`;
  const notice = '<div class="fontHeadlineSmall">Partial match</div>';

  test('real results listed before the notice are kept', async () => {
    const html = `<div role="main"><div role="feed">${card('Real')}${notice}${card('Junk')}<span>You've reached the end of the list.</span></div></div>`;
    const { value, fault } = await scrape(html);
    expect(fault).toBeUndefined();
    expect(value?.raw_listing_count).toBe(1);
    expect(value?.place_urls).toHaveLength(1);
    expect(value?.place_urls[0]).toContain('/maps/place/Real/');
  });

  test('a card that only mentions the phrase stays a result', async () => {
    const html = partial()
      .replace('<div class="Bt0TOd fontHeadlineSmall">Partial match</div>', '')
      .replace('>No reviews<', '>Partial match<');
    const { value, fault } = await scrape(html);
    expect(fault).toBeUndefined();
    expect(value?.raw_listing_count).toBe(1);
    expect(value?.place_urls).toHaveLength(1);
  });
});

// RS #680: Maps renders the card on /maps/search/ and rewrites the URL to
// /maps/place/… a few seconds later. Fixture captured from Google Maps.
describe('single place card before the URL rewrite (RS #680)', () => {
  const FIXTURE_BASE = 'http://127.0.0.1:19999/maps';
  const SEARCH_URL = `${FIXTURE_BASE}/search/nha+hat`;
  const PLACE_PATH =
    '/maps/place/Hanoi+Opera+House/data=!4m6!3m5!1s0x3135abebf87e0011:0x647af200da508d2b!8m2!3d21.0242501!4d105.8576249';
  const PLACE_URL = `http://127.0.0.1:19999${PLACE_PATH}`;
  const html = readFileSync(
    new URL('./test-fixtures/maps-single-place-before-rewrite-en.html', import.meta.url),
    'utf8',
  );

  // The URL changes on the given page read: the probe takes the first two.
  const scrape = async (rewriteAtRead: number, extra: Record<string, unknown> = {}) =>
    withFixturePage(html, SEARCH_URL, (page) => {
      const real = page as unknown as { evaluate: (fn: () => unknown) => Promise<unknown> };
      let reads = 0;
      const rewriting = {
        evaluate: (fn: () => unknown) => {
          reads += 1;
          if (reads === rewriteAtRead) window.history.replaceState(null, '', PLACE_PATH);
          return real.evaluate(fn);
        },
      };
      return scrapeUnitOnPage(
        rewriting as never,
        {
          profileDir: '/tmp/p',
          unitType: 'keyword_search',
          keyword: 'nha hat',
          baseUrl: FIXTURE_BASE,
          ...extra,
        } as never,
        async (url) => ({ url, title: 'Google Maps' }),
        inspectGoogleMapsPage,
      );
    });

  test('a keyword unit waits for the place URL and saves the place', async () => {
    expect(await scrape(5)).toMatchObject({
      places: [
        {
          name: 'Hanoi Opera House',
          canonical_url: PLACE_URL,
          place_id: '0x3135abebf87e0011:0x647af200da508d2b',
          phone: '0900000000',
          latitude: 21.0242501,
          longitude: 105.8576249,
        },
      ],
      raw_listing_count: 1,
      reached_end: true,
    });
  });

  test('a grid unit waits for the place URL and lists it', async () => {
    const grid = { unitType: 'grid_cell', unitPayload: { center_lat: 21.02, center_lng: 105.85 } };
    expect(await scrape(5, grid)).toMatchObject({ place_urls: [PLACE_URL], raw_listing_count: 1 });
  });

  test('a URL that never changes is still an error, not 0 results', async () => {
    await expect(scrape(Number.POSITIVE_INFINITY)).rejects.toMatchObject({
      kind: 'invalid_response',
      retryable: true,
    });
  });
});
