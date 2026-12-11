/**
 * The app's wiring of the NET-1 modules (RS-V4 P2, #186): the real `fetch`, and the stores that
 * still go through the native commands because no worker op exists for them yet.
 *
 * This file imports "rustsale/native", so the pure modules (netGuard, facebookNet, countryDownload)
 * stay testable without the Rust crate.
 */

import { Facebook, GoogleMapsMore } from "rustsale/native";
import { type DiscoverResult, type FacebookAccountStore, type SaveRequest, NO_TOKEN_EXCHANGE, discoverPages, saveFacebookAccount } from "./facebookNet";
import type { FetchFn } from "./netGuard";

/** NSH's global `fetch`, typed as the part of it the NET modules use. */
export const netFetch: FetchFn = (url, init) => fetch(url, init as Parameters<typeof fetch>[1]) as unknown as ReturnType<FetchFn>;

/**
 * Saves through `Facebook.saveAccount`, which verifies the token with Meta once more and writes the
 * row. The second check goes away when the worker op `facebook.saveAccount` (W6, Toro) replaces this.
 */
export const nativeAccountStore: FacebookAccountStore = {
  async save(request: SaveRequest) {
    await Facebook.saveAccount({
      pageId: request.pageId,
      pageName: request.pageName,
      avatarUrl: request.avatarUrl ?? undefined,
      accessToken: request.accessToken,
      grantedScopes: request.grantedScopes,
    });
  },
};

/** Verifies the Page token with Meta over `fetch`, then saves it. Throws `NetError` for the person's own mistakes. */
export async function saveAccountChecked(request: SaveRequest): Promise<void> {
  await saveFacebookAccount({ fetch: netFetch, store: nativeAccountStore }, request);
}

/** Lists the Pages a token grants over `fetch`. No token exchange: that needs the App Secret (W6). */
export function discoverPagesChecked(token: string): Promise<DiscoverResult> {
  return discoverPages({ fetch: netFetch, exchanger: NO_TOKEN_EXCHANGE }, token, null);
}

/**
 * Loads a country's administrative data. Still the native command (it downloads, unzips and writes
 * in one step); `countryDownload.loadCountryViaFetch` replaces it once worker op P2-3/W7 takes the archives.
 */
export function loadCountryStatus(code: string, forceRefresh: boolean): Promise<unknown> {
  return GoogleMapsMore.loadCountry(code, forceRefresh);
}
