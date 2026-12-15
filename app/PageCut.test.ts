import { expect, test } from "nsh/test";
import { cutPage, readPages } from "./stores/pageCut";

const rows = (ids: number[]) => ids.map((id) => ({ id }));

test("cutPage pages a whole list by id like the worker does", () => {
  const all = rows([5, 1, 9, 3, 7]);
  const first = cutPage(all, null, 2);
  expect(first).toEqual({ items: rows([1, 3]), nextCursor: 3 });
  const second = cutPage(all, first.nextCursor, 2);
  expect(second).toEqual({ items: rows([5, 7]), nextCursor: 7 });
  expect(cutPage(all, second.nextCursor, 2)).toEqual({ items: rows([9]), nextCursor: null });
});

test("cutPage of an empty list, or a page that exactly fits, has no next cursor", () => {
  expect(cutPage([], null, 50)).toEqual({ items: [], nextCursor: null });
  expect(cutPage(rows([1, 2]), null, 2)).toEqual({ items: rows([1, 2]), nextCursor: null });
});

test("readPages follows the cursor, stops at the last page, and says when the cap cut it short", async () => {
  const all = rows([1, 2, 3, 4, 5]);
  const calls: (number | null)[] = [];
  const fetch = async (after: number | null) => { calls.push(after); return cutPage(all, after, 2); };
  expect(await readPages(fetch, 5)).toEqual({ items: all, more: false });
  expect(calls).toEqual([null, 2, 4]);
  calls.length = 0;
  expect(await readPages(fetch, 2)).toEqual({ items: rows([1, 2, 3, 4]), more: true });
  expect(calls).toEqual([null, 2]);
});
