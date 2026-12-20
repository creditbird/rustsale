/**
 * RS-V4 #402 (parent #398): the one channel registry. Label, aliases, Lucide icon, static badge style and the
 * filter pill style of every channel live here, so a new channel is one entry and no screen hard-codes
 * `if (channel === "zalo")` branches that skip the others.
 *
 * Pure data and pure functions (the icon is a type-only import): it tests without a core or a window.
 * Colors are semantic tokens of `app/theme.json` only (Daylight and Midnight), never raw hex.
 */
import type { Tokens } from "nsh";
import type { IconName } from "../ui/Icon";

export type ChannelId = "zalo" | "whatsapp" | "messenger" | "email" | "telegram" | "other";

/** Channels a user can filter an inbox by (everything but the catch-all `other`). */
export type FilterableChannelId = Exclude<ChannelId, "other">;

export interface ChannelBadgeStyle {
  /** Pill border + tinted background. */
  pill: string;
  /** Label color. */
  text: string;
  /** Icon tint. */
  tint: string;
}

/** RS #494: the round brand glyph of a channel (corner of an avatar, chat header, merged-conversation chip). */
export interface ChannelGlyphStyle {
  /** Disc fill (a semantic token class). */
  bg: string;
  /** Glyph tint on the disc. */
  tint: string;
  /** Theme tokens of a two-colour gradient disc (Messenger); the fill `bg` is the fallback. */
  gradient?: readonly [keyof Tokens, keyof Tokens];
}

export interface ChannelFilterStyle {
  activePill: string;
  activeText: string;
  activeTint: string;
  activeCountBg: string;
  activeCountText: string;
}

export interface ChannelSpec {
  id: ChannelId;
  label: string;
  /** Lower-case keys (besides `id`) that normalize to this channel. */
  aliases: readonly string[];
  icon: IconName;
  badge: ChannelBadgeStyle;
  glyph: ChannelGlyphStyle;
  filter: ChannelFilterStyle;
}

export const CHANNEL_REGISTRY: Readonly<Record<ChannelId, ChannelSpec>> = {
  zalo: {
    id: "zalo",
    label: "Zalo",
    aliases: [],
    icon: "channel-zalo",
    badge: { pill: "border border-accent/25 bg-accent/15", text: "text-accent-text", tint: "tint-accent-text" },
    glyph: { bg: "bg-accent", tint: "tint-accent-ink" },
    filter: {
      activePill: "border-accent bg-accent hover:bg-accent/90 active:bg-accent/80",
      activeText: "text-accent-ink",
      activeTint: "tint-accent-ink",
      activeCountBg: "bg-accent-ink/20",
      activeCountText: "text-accent-ink",
    },
  },
  whatsapp: {
    id: "whatsapp",
    label: "WhatsApp",
    aliases: ["wa"],
    icon: "channel-whatsapp",
    badge: { pill: "border border-success/25 bg-success/15", text: "text-success", tint: "tint-success" },
    glyph: { bg: "bg-success", tint: "tint-success-ink" },
    filter: {
      activePill: "border-success bg-success hover:bg-success/90 active:bg-success/80",
      activeText: "text-success-ink",
      activeTint: "tint-success-ink",
      activeCountBg: "bg-success-ink/20",
      activeCountText: "text-success-ink",
    },
  },
  messenger: {
    id: "messenger",
    label: "Messenger",
    aliases: ["facebook", "fb"],
    icon: "zap",
    badge: {
      pill: "border border-messenger/25 bg-messenger/15",
      text: "text-messenger-text",
      tint: "tint-messenger-text",
    },
    glyph: { bg: "bg-messenger", tint: "tint-messenger-ink", gradient: ["messenger", "accent"] },
    filter: {
      activePill: "border-messenger bg-messenger hover:bg-messenger/90 active:bg-messenger/80",
      activeText: "text-messenger-ink",
      activeTint: "tint-messenger-ink",
      activeCountBg: "bg-messenger-ink/20",
      activeCountText: "text-messenger-ink",
    },
  },
  email: {
    id: "email",
    label: "Email",
    aliases: ["mail"],
    icon: "mail",
    badge: { pill: "border border-warning/25 bg-warning/15", text: "text-warning", tint: "tint-warning" },
    glyph: { bg: "bg-ink-tertiary", tint: "tint-app" },
    filter: {
      activePill: "border-warning bg-warning hover:bg-warning/90 active:bg-warning/80",
      activeText: "text-warning-ink",
      activeTint: "tint-warning-ink",
      activeCountBg: "bg-warning-ink/20",
      activeCountText: "text-warning-ink",
    },
  },
  telegram: {
    id: "telegram",
    label: "Telegram",
    aliases: ["tg"],
    icon: "send",
    badge: {
      pill: "border border-telegram/25 bg-telegram/15",
      text: "text-telegram-text",
      tint: "tint-telegram-text",
    },
    glyph: { bg: "bg-telegram", tint: "tint-telegram-ink" },
    filter: {
      activePill: "border-telegram bg-telegram hover:bg-telegram/90 active:bg-telegram/80",
      activeText: "text-telegram-ink",
      activeTint: "tint-telegram-ink",
      activeCountBg: "bg-telegram-ink/20",
      activeCountText: "text-telegram-ink",
    },
  },
  other: {
    id: "other",
    label: "Kênh",
    aliases: [],
    icon: "globe",
    badge: { pill: "border border-edge bg-ink/8", text: "text-ink-secondary", tint: "tint-ink-secondary" },
    glyph: { bg: "bg-ink-tertiary", tint: "tint-app" },
    filter: {
      activePill: "border-ink bg-ink hover:bg-ink/90 active:bg-ink/80",
      activeText: "text-app",
      activeTint: "tint-app",
      activeCountBg: "bg-app/20",
      activeCountText: "text-app",
    },
  },
};

/** Registry order: the order channels list in filters. `other` is last. */
export const CHANNEL_IDS: readonly ChannelId[] = ["zalo", "whatsapp", "messenger", "email", "telegram", "other"];

/** The channels an inbox can be filtered by, in registry order. */
export const FILTERABLE_CHANNEL_IDS: readonly FilterableChannelId[] = ["zalo", "whatsapp", "messenger", "email", "telegram"];

const ALIAS_TO_ID: ReadonlyMap<string, ChannelId> = (() => {
  const map = new Map<string, ChannelId>();
  for (const id of CHANNEL_IDS) {
    if (id === "other") continue;
    map.set(id, id);
    for (const alias of CHANNEL_REGISTRY[id].aliases) map.set(alias, id);
  }
  return map;
})();

/** `fb`/`facebook` -> messenger, `wa` -> whatsapp, `tg` -> telegram, `mail` -> email; anything unknown -> `other`. */
export function normalizeChannel(raw: string | null | undefined): ChannelId {
  const key = (raw ?? "").trim().toLowerCase();
  return ALIAS_TO_ID.get(key) ?? "other";
}

export function channelSpec(raw: string | null | undefined): ChannelSpec {
  return CHANNEL_REGISTRY[normalizeChannel(raw)];
}

/** Display label: the registry label of a known channel, else the raw text (or "Kênh"). */
export function channelLabel(raw: string | null | undefined): string {
  const id = normalizeChannel(raw);
  if (id !== "other") return CHANNEL_REGISTRY[id].label;
  return (raw ?? "").trim() || CHANNEL_REGISTRY.other.label;
}

/** True when `raw` is a channel a user can filter by (a known channel, not the catch-all). */
export function isFilterableChannel(raw: string | null | undefined): raw is FilterableChannelId {
  const id = normalizeChannel(raw);
  return id !== "other" && id === (raw ?? "").trim().toLowerCase();
}

/** Inbox filter options: "Mọi kênh" first, then every registered channel. */
export function inboxChannelOptions(): { id: "all" | FilterableChannelId; label: string }[] {
  return [
    { id: "all", label: "Mọi kênh" },
    ...FILTERABLE_CHANNEL_IDS.map((id) => ({ id, label: CHANNEL_REGISTRY[id].label })),
  ];
}
