/**
 * RS #494: the chat header keeps three buttons (search, customer info, ⋯). Pin, mute, link / create / relink / unlink lead,
 * members, sync and delete live in the ⋯ menu (`conv-more-menu`). These helpers open the menu on demand so a test names the
 * item it wants and nothing else.
 */
type MenuApp = {
  press(sel: string): Promise<unknown>;
  shows(sel: string): boolean;
  waitFor(sel: string, opts?: { timeout?: number }): Promise<unknown>;
  waitUntil(cond: () => boolean, opts?: { timeout?: number }): Promise<unknown>;
  keyboard: { press(key: string): Promise<unknown> };
};

const MORE = "id:conv-more-btn";
const MENU = "id:conv-more-menu";

async function open(app: MenuApp): Promise<void> {
  if (app.shows(MENU)) return;
  await app.waitFor(MORE, { timeout: 8000 });
  await app.press(MORE);
  await app.waitFor(MENU, { timeout: 4000 });
}

/** Dismisses the menu the way a user does (Escape) and waits until its popup, and the press-outside layer, are gone. */
export async function closeMenu(app: MenuApp): Promise<void> {
  if (!app.shows(MENU)) return;
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(MENU), { timeout: 2000 });
}
const close = closeMenu;

/** True when the item is in the ⋯ menu (opens and closes it); false when the header has no ⋯ button. */
export async function menuShows(app: MenuApp, sel: string): Promise<boolean> {
  if (!app.shows(MORE)) return false;
  await open(app);
  const found = app.shows(sel);
  await close(app);
  return found;
}

/** Opens the ⋯ menu when it is not open and presses the item. */
export async function pressMenu(app: MenuApp, sel: string): Promise<void> {
  if (!app.shows(sel)) await open(app);
  await app.press(sel);
  // An item closes the menu; wait for its popup (and the press-outside layer) to leave before the next press.
  await app.waitUntil(() => !app.shows(MENU), { timeout: 2000 }).catch(() => undefined);
}

/** Waits until the item is in the ⋯ menu (the menu is re-opened between polls). */
export async function waitMenu(app: MenuApp, sel: string, opts: { timeout?: number } = {}): Promise<void> {
  const until = Date.now() + (opts.timeout ?? 8000);
  while (Date.now() < until) {
    if (await menuShows(app, sel)) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`${sel} never showed in the ⋯ menu`);
}
