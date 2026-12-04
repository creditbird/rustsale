/**
 * Shared class recipes. Tokens only (see docs/v3/DESIGN.md): hover is ink at 6%, pressed 8%, focus is a 2px ring.
 * Components compose these strings; screens reach for the components, not for raw colours.
 */
export const FOCUS = "focus-visible:ring-2 focus-visible:ring-focus";
export const PRESS = "hover:bg-ink/6 active:bg-ink/8";
/** A row inside a list or menu: 6px radius, ink wash on hover and when selected. */
export const ROW = `rounded-[6px] ${PRESS} selected:bg-ink/8 ${FOCUS}`;
/** A text field: 8px radius, hairline border that turns to the focus colour. */
export const FIELD = "rounded-[8px] border border-hairline bg-app text-ink placeholder:text-ink-tertiary focus:border-focus";
/** A card on the panel: 12px radius, flat, hairline edge. Never nest one in another. */
export const CARD = "rounded-[12px] border border-edge bg-card";
/** The popup of a Select or menu: floating, so it casts a shadow. */
export const POPUP = "rounded-[12px] border border-edge bg-menu p-1 shadow-lg";
/** A row of a Select or menu popup: 6px radius, ink wash for the highlighted and chosen rows. */
export const POPUP_ITEM = "rounded-[6px] px-3 py-1.5 focus:bg-menu-hover selected:bg-menu-active";
