import type { Page } from 'playwright-core';

export type GoogleMapsPageState =
  | 'ready'
  | 'empty_results'
  | 'place_unavailable'
  | 'captcha'
  | 'consent_required'
  | 'rate_limited'
  | 'blank_page'
  // RS #551: a search that resolved straight to one place without a
  // `div[role="feed"]`. Not DOM breakage.
  | 'empty_or_single_result'
  // RS #587: a search page that has the Maps shell but no feed, no place link, no
  // place card and no empty-result copy. We cannot tell a 0-result query from a page
  // that did not render, so it must never be reported as a completed 0-result unit.
  | 'feed_not_found'
  // RS #682: a /maps/place/ page whose place panel never rendered (no [role="main"],
  // no h1 with text, no place data rows, no place links). Retryable after one reload,
  // unlike a rendered page whose layout changed (selector_changed).
  | 'place_not_loaded'
  | 'selector_changed';

export interface GoogleMapsPageSnapshot {
  url: string;
  title?: string;
  bodyText?: string;
  hasFeed?: boolean;
  hasPlaceHeading?: boolean;
  hasEmptyPlaceHeading?: boolean;
  // RS #640: text of each results panel that holds no card and is not loading. The body
  // stands in when there is no [role="main"]; absent means only `bodyText` is known.
  panelTexts?: string[];
  // RS #551 structural signals for layouts without a result feed.
  hasSearchBox?: boolean;
  hasPlaceLinks?: boolean;
  hasPlaceDetail?: boolean;
  // RS #682 structural signals separating an unloaded /maps/place/ shell from a rendered
  // page with an unknown layout.
  hasMain?: boolean;
  hasHeading?: boolean;
  hasPlaceDataRows?: boolean;
  hasConsentDialog?: boolean;
  hasCaptchaChallenge?: boolean;
}

export interface GoogleMapsClassification {
  state: GoogleMapsPageState;
  // Stable snake_case code naming the rule that produced `state`, for diagnostics.
  reason: string;
}

export function classifyGoogleMapsPageState(
  snapshot: GoogleMapsPageSnapshot,
): GoogleMapsPageState {
  return classifyGoogleMapsPage(snapshot).state;
}

export function classifyGoogleMapsPage(snapshot: GoogleMapsPageSnapshot): GoogleMapsClassification {
  const url = snapshot.url.toLowerCase();
  const body = (snapshot.bodyText ?? '').toLowerCase();
  const isPlaceUrl = url.includes('/maps/place/');

  // Structural signals are checked before body text, and body text is only
  // consulted once the structural signals are absent. Listing and review text
  // routinely contains phrases such as "try again later" or "no results found",
  // and a text-first order let ordinary page content pause an entire job.
  // A challenge can be served as an overlay that leaves the underlying feed DOM
  // intact, so the structural captcha signal has to outrank the feed.
  // 1. Structural signals that definitively indicate a hard block / captcha / consent overlay
  // even if the underlying feed DOM is still mounted in the background.
  if (
    url.includes('/sorry/') ||
    snapshot.hasCaptchaChallenge ||
    body.includes('unusual traffic') ||
    body.includes('not a robot') ||
    body.includes('recaptcha') ||
    body.includes('lưu lượng bất thường') ||
    body.includes('lưu lượng truy cập bất thường') ||
    body.includes('không phải là người máy') ||
    body.includes('xác minh bạn là con người')
  ) {
    return { state: 'captcha', reason: 'captcha_signal' };
  }

  if (url.includes('consent.google.') || snapshot.hasConsentDialog) {
    return { state: 'consent_required', reason: 'consent_structural' };
  }

  // 2. An error page can render an h1 (for example "Error") without being a
  // place or a result list, so it must not count as ready through the heading
  // signal alone.
  if (!snapshot.hasFeed && looksLikeErrorPage(snapshot.title ?? '', body)) {
    return { state: 'selector_changed', reason: 'error_page' };
  }

  // 3. Structural presence of the search results feed, or of a place heading on a
  // /maps/place/ page. RS #585: on a search URL a non-empty [role="main"] h1 (the
  // "Results" heading, or a place title) plus map chrome buttons exists before
  // `div[role="feed"]` mounts, so the heading alone must not report `ready`; the
  // scraper would hand an unmounted page to scrollFeed and fail selector_changed.
  // A search URL without a feed falls through: a single place card is caught by
  // 3b, an empty shell is polled until the feed mounts (step 6), and place links
  // without a feed stay selector_changed.
  if (snapshot.hasFeed || (snapshot.hasPlaceHeading && isPlaceUrl)) {
    return {
      state: 'ready',
      reason: snapshot.hasFeed ? 'feed_mounted' : 'place_heading_on_place_url',
    };
  }

  // 3b. RS #551: a single place rendered without a feed and without the map
  // chrome that `hasPlaceHeading` needs. This is structural evidence, so it is
  // checked before the body-text fallbacks (a place's reviews can contain
  // "try again later" or "no results found").
  if (snapshot.hasPlaceDetail) {
    return { state: 'empty_or_single_result', reason: 'place_detail_without_feed' };
  }

  // 4. Fallback text inspection when structural feed/heading is absent
  if (
    body.includes('before you continue to google') ||
    body.includes('trước khi tiếp tục đến google') ||
    body.includes('trước khi bạn tiếp tục đến google') ||
    body.includes('trước khi tiếp tục') ||
    body.includes('chấp nhận tất cả') ||
    body.includes('đồng ý tất cả')
  ) {
    return { state: 'consent_required', reason: 'consent_text' };
  }

  if (
    body.includes('too many requests') ||
    body.includes('rate limit') ||
    body.includes('try again later') ||
    body.includes('quá nhiều yêu cầu') ||
    body.includes('thử lại sau') ||
    body.includes('vui lòng thử lại sau')
  ) {
    return { state: 'rate_limited', reason: 'rate_limit_text' };
  }

  // RS #640: without a feed, only a panel that is wholly a Maps message means 0 results,
  // and never on a page that lists places. The scraper also asks for it to stay.
  if (!snapshot.hasPlaceLinks && (snapshot.panelTexts ?? [body]).some(isEmptyFeedMessage)) {
    return isPlaceUrl
      ? { state: 'place_unavailable', reason: 'empty_message_on_place_url' }
      : { state: 'empty_results', reason: 'empty_copy_recognised' };
  }
  // A place unit may still call a withdrawn place gone from the phrase alone. A search
  // unit does not count this verdict as 0 results.
  if (isPlaceUrl && hasEmptyResultCopy(body)) {
    return { state: 'place_unavailable', reason: 'empty_copy_on_place_url' };
  }

  // 5. A withdrawn or non-existent /maps/place/ URL renders an empty (hidden)
  // [role="main"] h1 alongside ordinary map chrome buttons instead of a place
  // heading. Report it explicitly so the Rust scraper can apply a short settle
  // window and classify it as PlaceUnavailable without 20 s SelectorChanged polling.
  if (isPlaceUrl && snapshot.hasEmptyPlaceHeading) {
    return { state: 'place_unavailable', reason: 'empty_place_heading' };
  }

  if (body.trim().length === 0) {
    return { state: 'blank_page', reason: 'blank_body' };
  }

  // 6. RS #551 / #587 / #631: the Maps search shell is present (search box) but there is
  // no feed, no place link, no place detail and no known empty-result phrase. Other text in
  // the panel ("Sponsored", a heading) proves nothing, so this is never a completed 0-result
  // unit. Search URLs pin `hl=en`, so a locale we have no phrase for should not occur; if it
  // does, the job reports it instead of silently returning 0. If the feed container merely
  // changed, place links would still be present, so that case keeps reporting
  // selector_changed.
  // A /maps/place/ URL always renders the search box, so the search rule never applies
  // there. Separate an unloaded place shell (no [role="main"], no h1 with text, no place
  // data rows, no place links) from a rendered page with an unknown layout (RS #682).
  if (!isPlaceUrl && snapshot.hasSearchBox && !snapshot.hasPlaceLinks) {
    return { state: 'feed_not_found', reason: 'search_shell_without_feed_or_empty_copy' };
  }
  if (
    isPlaceUrl &&
    !snapshot.hasMain &&
    !snapshot.hasHeading &&
    !snapshot.hasPlaceDataRows &&
    !snapshot.hasPlaceDetail &&
    !snapshot.hasPlaceLinks
  ) {
    return { state: 'place_not_loaded', reason: 'place_panel_not_rendered' };
  }
  return {
    state: 'selector_changed',
    reason: snapshot.hasPlaceLinks ? 'place_links_without_feed' : 'unknown_page_layout',
  };
}

const EMPTY_RESULT_PHRASES = [
  'no results found',
  'không tìm thấy kết quả',
  'không tìm thấy bất kỳ kết quả',
  'không thể tìm thấy',
  'google maps không thể tìm thấy',
  'google maps không tìm thấy',
  'chúng tôi không tìm thấy',
  'không có kết quả',
  "couldn't find",
  'cannot find',
  "google maps can't find",
  'google maps cannot find',
  'make sure your search is spelled correctly',
  'đảm bảo rằng tất cả các từ đều đúng chính tả',
  '検索結果はありません',
  'ไม่พบผลลัพธ์',
];

/** Whether `text` carries an empty-result message we recognise. */
export function hasEmptyResultCopy(text: string): boolean {
  const normalised = text.toLowerCase().replace(/’/g, "'");
  return EMPTY_RESULT_PHRASES.some((phrase) => normalised.includes(phrase));
}

// RS #638: inside a result feed the text may belong to a card (a place name, a review),
// so a phrase found somewhere in it proves nothing. The whole feed text has to be the
// message: it starts with a sentence Maps itself writes and nothing unrelated surrounds it.
const EMPTY_FEED_MESSAGES = [
  /^no results found( for .+)?\.?$/,
  /^(không tìm thấy (bất kỳ )?kết quả|không có kết quả)( nào)?( cho .+)?\.?$/,
  /^google maps (can't|cannot) find .+$/,
  /^google maps không (thể )?tìm thấy .+$/,
  /^検索結果はありません。?$/,
  /^ไม่พบผลลัพธ์\.?$/,
];
// The advice Maps prints under the message.
const SPELLING_HINT = /(make sure your search is spelled correctly|(hãy )?đảm bảo rằng tất cả các từ đều đúng chính tả).*$/;

/** Whether the complete text of a result feed or panel is an empty-result message. */
export function isEmptyFeedMessage(feedText: string): boolean {
  const text = feedText.toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ').trim();
  if (text.length === 0 || text.length > 500) return false;
  const message = text.replace(SPELLING_HINT, '').trim();
  // The hint on its own is also something only Maps writes.
  return message === '' || EMPTY_FEED_MESSAGES.some((pattern) => pattern.test(message));
}

function looksLikeErrorPage(title: string, body: string): boolean {
  const text = `${title}\n${body}`.toLowerCase();
  return (
    text.includes('server error') ||
    text.includes('the server encountered an error') ||
    text.includes("500. that's an error") ||
    text.includes('500. that’s an error') ||
    text.includes('this page isn’t working') ||
    text.includes("this page isn't working") ||
    text.includes('service unavailable')
  );
}

export type GoogleMapsUrlKind = 'search' | 'place' | 'other';

/** Bounded counters describing a probed page. Never contains page text, URLs or the query. */
export interface GoogleMapsPageDiagnostics {
  urlKind: GoogleMapsUrlKind;
  feeds: number;
  placeLinks: number;
  headings: number;
  hasSearchBox: boolean;
  hasPlaceDetail: boolean;
  bodyChars: number;
}

export function urlKindOf(rawUrl: string): GoogleMapsUrlKind {
  const url = rawUrl.toLowerCase();
  if (url.includes('/maps/place/')) return 'place';
  if (url.includes('/maps/search/')) return 'search';
  return 'other';
}

export async function inspectGoogleMapsPage(page: Page): Promise<{
  state: GoogleMapsPageState;
  url: string;
  title: string;
  hasPlaceDetail?: boolean;
  reason?: string;
  diag?: GoogleMapsPageDiagnostics;
}> {
  const snapshot = await page.evaluate(() => {
    const mainHeadings = Array.from(document.querySelectorAll('[role="main"] h1'));
    const hasMapChrome = Boolean(document.querySelector('[data-item-id], [role="main"] button'));
    const hasNonEmptyHeading = mainHeadings.some(
      (heading) => (heading.textContent ?? '').trim().length > 0,
    );
    const hasAnyNonEmptyHeading = Array.from(document.querySelectorAll('h1')).some(
      (heading) => (heading.textContent ?? '').trim().length > 0,
    );
    const mainPanels = Array.from(document.querySelectorAll('[role="main"]'));
    const hasPlaceDataRows = Boolean(
      document.querySelector(
        '[data-item-id="address"], [data-item-id^="phone:"], [data-item-id="authority"]',
      ),
    );
    const panelTexts = (mainPanels.length > 0 ? mainPanels : document.body ? [document.body] : [])
      .filter(
        (panel) =>
          !panel.querySelector('[role="article"], img, [role="progressbar"], [aria-busy="true"]') &&
          // The real empty page offers one link, to Google Search. Any other link is content.
          Array.from(panel.querySelectorAll('a[href]')).every(
            (link, index) =>
              index === 0 &&
              (link.getAttribute('href') ?? '').startsWith('/search?') &&
              ['try google search instead', 'dùng thử google tìm kiếm'].includes(
                (link.textContent ?? '').trim().toLowerCase(),
              ),
          ),
      )
      .map((panel) =>
        ((panel === document.body ? document.body.innerText : panel.textContent) ?? '').slice(0, 2000),
      );
    return {
      panelTexts,
      feeds: document.querySelectorAll('div[role="feed"]').length,
      placeLinkCount: document.querySelectorAll('a[href*="/maps/place/"]').length,
      headingCount: document.querySelectorAll('h1').length,
      url: window.location.href,
      title: document.title,
      bodyText: document.body?.innerText.slice(0, 20_000) ?? '',
      hasFeed: Boolean(document.querySelector('div[role="feed"]')),
      // A place that no longer exists renders an empty (hidden) h1 next to the
      // ordinary map buttons, so the heading only counts when it carries text.
      hasPlaceHeading: hasNonEmptyHeading && hasMapChrome,
      hasEmptyPlaceHeading: mainHeadings.length > 0 && !hasNonEmptyHeading && hasMapChrome,
      hasMain: mainPanels.length > 0,
      hasHeading: hasAnyNonEmptyHeading,
      hasPlaceDataRows,
      hasSearchBox: Boolean(
        document.querySelector('input#searchboxinput, input[name="q"], [role="search"] input'),
      ),
      hasPlaceLinks: Boolean(document.querySelector('a[href*="/maps/place/"]')),
      // A single place card: a non-empty heading next to place data rows.
      hasPlaceDetail: hasAnyNonEmptyHeading && hasPlaceDataRows,
      hasConsentDialog: Boolean(
        document.querySelector(
          'form[action*="consent"], [role="dialog"] [aria-label*="consent" i], [role="dialog"] [aria-label*="Đồng ý" i], [role="dialog"] [aria-label*="Chấp nhận" i]',
        ),
      ),
      hasCaptchaChallenge: Boolean(
        document.querySelector(
          'iframe[src*="recaptcha"], form#captcha-form, .g-recaptcha, [id*="recaptcha"]',
        ),
      ),
    };
  });
  const classification = classifyGoogleMapsPage(snapshot);
  return {
    state: classification.state,
    reason: classification.reason,
    url: snapshot.url,
    title: snapshot.title,
    hasPlaceDetail: snapshot.hasPlaceDetail,
    diag: {
      urlKind: urlKindOf(snapshot.url),
      feeds: snapshot.feeds,
      placeLinks: snapshot.placeLinkCount,
      headings: snapshot.headingCount,
      hasSearchBox: Boolean(snapshot.hasSearchBox),
      hasPlaceDetail: Boolean(snapshot.hasPlaceDetail),
      bodyChars: (snapshot.bodyText ?? '').length,
    },
  };
}
