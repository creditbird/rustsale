/**
 * Shared class recipes. Tokens only (see docs/v3/DESIGN.md and OpenMausBot UI/UX):
 * hover is ink at 6%, pressed 8%, keyboard focus ring is for buttons/controls only (never inputs/selects).
 * Hard motion ceiling: <= 200ms everywhere; 150ms is the default for controls AND overlays (RS #456).
 */
export const MOTION_FAST = "duration-150 ease-out";
export const MOTION_OVERLAY = "duration-150 ease-out";
/** A popup (Popover, Select, menu) entrance/exit: 150ms fade + scale. Apply only while `!reduceMotion()`. */
export const POPUP_MOTION = `transition ${MOTION_FAST}`;
/** The popup's first-frame / ending look for `popupStartingClass` / `popupEndingClass` (`undefined` under reduceMotion). */
export const POPUP_FROM = "opacity-0 scale-95";
/**
 * iOS-style frosted glass (RS #456, NSH 0.10.1 `backdropFilter`). Every radius is <= 16px and glass is ONLY for
 * floating surfaces (HUD, popups, toasts, sticky headers) — never on a `<List>` row/item.
 */
export const BLUR_HUD = "blur(16px)";
export const BLUR_FLOAT = "blur(14px)";
export const BLUR_BAR = "blur(12px)";
export const BLUR_SCRIM = "blur(6px)";
/** Lightbox HUD (top bar, filmstrip): Liquid Glass on iOS/macOS 26+, a 16px blur everywhere else (`backdropFilter` is the fallback). */
export const GLASS_HUD_STYLE = { backdropFilter: BLUR_HUD, glassEffect: "regular" } as const;
/** Translucent floating surface (reads on Daylight and Midnight) to pair with `backdropFilter: BLUR_FLOAT`. */
export const GLASS_SURFACE = "bg-menu/94";
export const PRESS_SCALE =
  "transition duration-150 ease-out active:scale-[0.97] disabled:active:scale-100 motion-reduce:active:scale-100";
export const FOCUS = "focus-visible:ring-2 focus-visible:ring-focus";
export const PRESS = "transition-colors duration-150 ease-out hover:bg-ink/6 active:bg-ink/8";
/** A row inside a list or menu: 6px radius, pointer cursor, ink wash on hover and when selected. */
export const ROW = `rounded-[6px] cursor-pointer disabled:cursor-default ${PRESS} selected:bg-ink/8 ${FOCUS}`;
/** A text field: 8px radius, subtle edge border on inset surface; border darkens softly on hover/focus (no ring). */
export const FIELD =
  "rounded-[8px] border border-edge bg-inset text-[13px] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline disabled:opacity-50";
/** A multiline text area: OpenMausBot field recipe with comfortable vertical padding and line height (no ring). */
export const TEXTAREA =
  "min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline disabled:opacity-50";
/** A compact search field for toolbars and sidebars: borderless at rest, quiet border on hover/focus (no ring). */
export const SEARCH_FIELD =
  "h-8 rounded-[8px] border border-transparent bg-inset px-2.5 text-[13px] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-edge focus:border-hairline";
/** A card on the panel: 12px radius, flat, hairline edge. Never nest one in another. */
export const CARD = "rounded-[12px] border border-edge bg-card";
/** The popup of a Select or menu: floating, so it casts a shadow. */
export const POPUP = "rounded-[12px] border border-edge bg-menu/94 p-1 shadow-lg";
/** A row of a Select or menu popup: 6px radius, pointer cursor, ink wash for hover, active, highlighted and chosen rows. */
export const POPUP_ITEM =
  "rounded-[6px] px-3 py-1.5 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out hover:bg-menu-hover active:bg-menu-active focus:bg-menu-hover selected:bg-menu-active";
