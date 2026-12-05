// RS #110: the three v2 behaviours the v3 scraper screen lost: districts[] deep scan (G1), browser install (G2),
// and the headless switch (G3). The core is replaced by recording mocks, so no browser or network is touched.
import { expect, open, test } from "nsh/test";
import { Host } from "rustsale/native";
import { DISTRICT_LIMIT, isInstalled, jobRequest, toggleArea, validateAreas, type PickedArea } from "./stores/scraperRuntime";

const dir = `/tmp/rustsale-v3-scraper-gaps-${Date.now()}`;

const area = (id: number, name: string, country = "Vietnam"): PickedArea => ({
  geoname_id: id,
  name,
  canonical_path: `${country} > Hồ Chí Minh > ${name}`,
  country,
});
const Q1 = area(1, "Quận 1");
const Q3 = area(3, "Quận 3");

test("a deep scan request carries districts and the country, a text one does not", () => {
  const deep = jobRequest({ keyword: " cà phê ", location: "bỏ qua", areas: [Q1, Q3], box: null, headless: true });
  expect(deep).toEqual({
    mode: "keyword",
    keyword: "cà phê",
    location: "Vietnam",
    districts: [Q1.canonical_path, Q3.canonical_path],
    headless: true,
  });
  const text = jobRequest({ keyword: "cà phê", location: " Quận 1 ", areas: null, box: null, headless: true });
  expect(text).toEqual({ mode: "keyword", keyword: "cà phê", location: "Quận 1", headless: true });
  expect("districts" in text).toBe(false);
  const grid = jobRequest({ keyword: "k", location: "", areas: [Q1], box: { bbox: [1, 2, 3, 4], step: 2 }, headless: false });
  expect(grid).toMatchObject({ mode: "grid", bbox: [1, 2, 3, 4], step_km: 2, headless: false });
  expect("districts" in grid).toBe(false);
});

test("the headless flag follows the switch in every mode", () => {
  for (const headless of [true, false]) {
    expect(jobRequest({ keyword: "k", location: "", areas: null, box: null, headless }).headless).toBe(headless);
    expect(jobRequest({ keyword: "k", location: "", areas: [Q1], box: null, headless }).headless).toBe(headless);
    expect(jobRequest({ keyword: "k", location: "", areas: null, box: { bbox: [1, 2, 3, 4], step: 2 }, headless }).headless).toBe(headless);
  }
});

test("areas toggle, never repeat and never mix countries", () => {
  expect(toggleArea([], Q1)).toEqual([Q1]);
  expect(toggleArea([Q1], Q3)).toEqual([Q1, Q3]);
  expect(toggleArea([Q1, Q3], Q1)).toEqual([Q3]);
  const th = area(9, "Bangkok", "Thailand");
  expect(toggleArea([Q1, Q3], th)).toEqual([th]);
  expect(validateAreas([])).toContain("ít nhất một địa danh");
  expect(validateAreas([Q1])).toBeNull();
  expect(validateAreas(Array.from({ length: DISTRICT_LIMIT + 1 }, (_, i) => area(i, `A${i}`)))).toContain("Tối đa");
});

test("only an installed status counts as an installed browser", () => {
  expect(isInstalled({ installed: true, version: "1" })).toBe(true);
  expect(isInstalled({ installed: false })).toBe(false);
  expect(isInstalled(null)).toBe(false);
  expect(isInstalled("ok")).toBe(false);
});

interface Calls { create: Array<Record<string, unknown>>; resume: string[]; prepare: number }

/** The scraper screen on mocks: the browser starts as `installed`, and `prepareResult` is what the install answers. */
async function openScraper(installed: boolean, prepareResult: () => unknown = () => ({ installed: true })) {
  const calls: Calls = { create: [], resume: [], prepare: 0 };
  await Host.start(dir);
  const app = await open("./App.tsx", {
    modules: {
      "rustsale/native": {
        "GoogleMaps.listJobs": () => [],
        "GoogleMaps.runtimeStatus": () => ({ installed }),
        "GoogleMaps.createJob": (req: Record<string, unknown>) => {
          calls.create.push(req);
          return { id: "new" };
        },
        "GoogleMaps.resumeJob": (id: string) => {
          calls.resume.push(id);
          return { id };
        },
        "GoogleMapsMore.planGrid": () => ({
          area_km2: 100, width_km: 10, height_km: 10, requested_step_km: 2, effective_step_km: 2, estimated_cells: 25,
          recommended_step_km: null, exceeds_limit: false, estimated_chunks: 1,
        }),
        "GoogleMapsMore.prepareRuntime": () => {
          calls.prepare += 1;
          return prepareResult();
        },
        "GoogleMapsMore.presetProvinces": () => ({}),
        "GoogleMapsMore.countries": () => [{ code: "VN", name: "Vietnam" }],
        "GoogleMapsMore.countryStatus": () => ({ country_code: "VN", state: "ready", record_count: 3, last_error: null }),
        "GoogleMapsMore.areas": () => [
          { geoname_id: 1, name: "Quận 1", canonical_path: Q1.canonical_path, has_children: false },
          { geoname_id: 3, name: "Quận 3", canonical_path: Q3.canonical_path, has_children: false },
        ],
      },
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-scraper");
  await app.waitFor("id:scraper-start");
  return { app, calls };
}
const has = (app: Awaited<ReturnType<typeof openScraper>>["app"], s: string) => app.texts().some((t) => t.includes(s));

test("G1: several areas picked in the dialog go to createJob as districts", async () => {
  const { app, calls } = await openScraper(true);
  await app.waitUntil(() => has(app, "Trình duyệt: sẵn sàng"));
  await app.press("id:scraper-target-areas");
  expect(app.shows("id:scraper-location")).toBe(false);
  // No area yet: the form says so and nothing is sent.
  await app.type("id:scraper-keyword", "quán cà phê");
  await app.press("id:scraper-start");
  await app.waitFor("id:scraper-error");
  expect(has(app, "Chọn ít nhất một địa danh")).toBe(true);
  expect(calls.create.length).toBe(0);

  await app.press("id:keyword-pick-areas");
  await app.waitFor("id:country-VN");
  await app.press("id:country-VN");
  await app.waitFor("id:area-pick-1");
  await app.press("id:area-pick-1");
  await app.press("id:area-pick-3");
  await app.waitUntil(() => has(app, "Xong (2)"));
  await app.press("id:area-close");
  await app.waitFor("id:area-chip-1");
  expect(has(app, "Đã chọn 2 địa danh")).toBe(true);

  await app.press("id:scraper-start");
  await app.waitUntil(() => calls.create.length === 1);
  expect(calls.create[0]).toEqual({
    mode: "keyword",
    keyword: "quán cà phê",
    location: "Vietnam",
    districts: [Q1.canonical_path, Q3.canonical_path],
    headless: true,
  });
  // #113: the screen starts the job it just created.
  await app.waitUntil(() => calls.resume.length === 1);
  expect(calls.resume).toEqual(["new"]);
});

test("G1: a chip removes its area from the list", async () => {
  const { app, calls } = await openScraper(true);
  await app.press("id:scraper-target-areas");
  await app.press("id:keyword-pick-areas");
  await app.press("id:country-VN");
  await app.waitFor("id:area-pick-1");
  await app.press("id:area-pick-1");
  await app.press("id:area-pick-3");
  await app.press("id:area-close");
  await app.waitFor("id:area-chip-3");
  await app.press("id:area-chip-1");
  await app.waitUntil(() => !app.shows("id:area-chip-1"));
  await app.type("id:scraper-keyword", "tiệm bánh");
  await app.press("id:scraper-start");
  await app.waitUntil(() => calls.create.length === 1);
  expect(calls.create[0].districts).toEqual([Q3.canonical_path]);
});

test("G2: Create job installs the browser first when it is not installed", async () => {
  const { app, calls } = await openScraper(false);
  await app.waitUntil(() => has(app, "Trình duyệt: chưa cài đặt"));
  await app.type("id:scraper-keyword", "tiệm bánh");
  await app.press("id:scraper-start");
  await app.waitUntil(() => calls.create.length === 1);
  expect(calls.prepare).toBe(1);
  expect(has(app, "Trình duyệt: sẵn sàng")).toBe(true);
  expect(app.shows("id:runtime-install")).toBe(false);
});

test("G2: an installed browser is not installed again", async () => {
  const { app, calls } = await openScraper(true);
  await app.waitUntil(() => has(app, "Trình duyệt: sẵn sàng"));
  await app.type("id:scraper-keyword", "tiệm bánh");
  await app.press("id:scraper-start");
  await app.waitUntil(() => calls.create.length === 1);
  expect(calls.prepare).toBe(0);
});

test("G2: the install button prepares the browser and the status follows", async () => {
  const { app, calls } = await openScraper(false);
  await app.waitFor("id:runtime-install");
  await app.press("id:runtime-install");
  await app.waitUntil(() => has(app, "Trình duyệt: sẵn sàng"));
  expect(calls.prepare).toBe(1);
  expect(calls.create.length).toBe(0);
  expect(app.shows("id:runtime-install")).toBe(false);
});

test("G2: a failed install says why and no job is created", async () => {
  const { app, calls } = await openScraper(false, () => ({ installed: false }));
  await app.type("id:scraper-keyword", "tiệm bánh");
  await app.press("id:scraper-start");
  await app.waitFor("id:runtime-error");
  expect(has(app, "Cài trình duyệt lỗi")).toBe(true);
  expect(has(app, "Trình duyệt: cài đặt lỗi")).toBe(true);
  expect(calls.prepare).toBe(1);
  expect(calls.create.length).toBe(0);
  // The button is back for another try.
  await app.waitFor("id:runtime-install");
});

test("G3: headless is on by default and the switch turns it off for the job", async () => {
  const { app, calls } = await openScraper(true);
  await app.type("id:scraper-keyword", "mặc định");
  await app.press("id:scraper-start");
  await app.waitUntil(() => calls.create.length === 1);
  expect(calls.create[0].headless).toBe(true);

  await app.press("id:scraper-headless");
  await app.type("id:scraper-keyword", "có cửa sổ");
  await app.press("id:scraper-start");
  await app.waitUntil(() => calls.create.length === 2);
  expect(calls.create[1].headless).toBe(false);
  expect(calls.create[1].keyword).toBe("có cửa sổ");
});

test("the grid path keeps headless and starts the job it created", async () => {
  const { app, calls } = await openScraper(true);
  await app.press("id:scraper-headless");
  await app.press("id:scraper-mode-grid");
  await app.type("id:scraper-keyword", "lưới");
  await app.type("id:grid-lat-min", "10");
  await app.type("id:grid-lat-max", "10.1");
  await app.type("id:grid-lng-min", "106");
  await app.type("id:grid-lng-max", "106.1");
  await app.waitUntil(() => has(app, "~25 ô"));
  await app.press("id:scraper-start");
  await app.waitUntil(() => calls.create.length === 1);
  expect(calls.create[0]).toMatchObject({ mode: "grid", bbox: [10, 10.1, 106, 106.1], headless: false });
  expect("districts" in calls.create[0]).toBe(false);
  await app.waitUntil(() => calls.resume.length === 1);
});
