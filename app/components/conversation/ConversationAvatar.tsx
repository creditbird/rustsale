import { Image, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { FOCUS } from "../../ui";
import { safeMediaUrl, type ConversationMemberAvatar, type InboxItem } from "../../stores/conversationAdv";

/**
 * RS-V4 #402: Zalo-style avatars for the inbox list (40), the chat header (36) and group senders (28).
 * - 1:1: the round photo, else a round 1-2 letter initials avatar with a deterministic pastel tone.
 * - Group: its own photo, else a collage of member avatars (1 / 2 overlapping / 2x2 / 3 + "+N").
 *
 * The inbox and the chat are virtualized `<List>`s whose cells are recycled, so no cell owns a `signal()`:
 * the photos that failed to load are one module-level set keyed by URL (`failedAvatarUrls`), which every
 * cell reads and `<Image onError>` writes.
 */

// ---- Failed-photo registry (module level, recycle-safe) ----

const failedAvatarUrls = signal<ReadonlySet<string>>(new Set());

/** Remembers a photo URL that failed to load, so every avatar showing it falls back to initials. */
export function markAvatarFailed(url: string): void {
  if (url === "" || failedAvatarUrls().has(url)) return;
  const next = new Set(failedAvatarUrls());
  next.add(url);
  failedAvatarUrls.set(next);
}

export function isAvatarFailed(url: string | null | undefined): boolean {
  return url !== null && url !== undefined && failedAvatarUrls().has(url);
}

/** Forgets failed photos (a new session, or a test starting clean). */
export function resetFailedAvatars(): void {
  failedAvatarUrls.set(new Set());
}

/** The photo URL to load, or `null` when it is empty, unsafe or already failed. */
export function usableAvatarUrl(url: string | null | undefined): string | null {
  const safe = safeMediaUrl(url);
  return safe !== null && !isAvatarFailed(safe) ? safe : null;
}

// ---- Pure helpers ----

/** "Nguyễn Văn An" -> "NA"; "An" -> "A"; "" -> "?". First and last word, upper-cased, 1-2 letters. */
export function avatarInitials(name: string | null | undefined): string {
  const words = (name ?? "")
    .trim()
    .split(/\s+/)
    .filter((w) => w !== "");
  if (words.length === 0) return "?";
  const first = (w: string): string => {
    const m = /[\p{L}\p{N}]/u.exec(w);
    return (m ? m[0] : (Array.from(w)[0] ?? "?")).toUpperCase();
  };
  if (words.length === 1) return first(words[0]);
  return first(words[0]) + first(words[words.length - 1]);
}

export interface AvatarTone {
  bg: string;
  fg: string;
}

/** Six pastel/contrast token pairs of `theme.json` (`avatar-N-bg`/`avatar-N-fg`, Daylight and Midnight). */
export const AVATAR_TONES: readonly AvatarTone[] = [
  { bg: "bg-avatar-1-bg", fg: "text-avatar-1-fg" },
  { bg: "bg-avatar-2-bg", fg: "text-avatar-2-fg" },
  { bg: "bg-avatar-3-bg", fg: "text-avatar-3-fg" },
  { bg: "bg-avatar-4-bg", fg: "text-avatar-4-fg" },
  { bg: "bg-avatar-5-bg", fg: "text-avatar-5-fg" },
  { bg: "bg-avatar-6-bg", fg: "text-avatar-6-fg" },
];

/** A stable tone index (0-5) for a seed (a name or key): the same person keeps the same color. */
export function avatarToneIndex(seed: string | null | undefined): number {
  const s = (seed ?? "").trim().toLowerCase();
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h % AVATAR_TONES.length;
}

export function avatarTone(seed: string | null | undefined): AvatarTone {
  return AVATAR_TONES[avatarToneIndex(seed)];
}

export type GroupAvatarKind = "initials" | "single" | "pair" | "grid" | "grid_more";

export interface GroupAvatarCell {
  displayName: string | null;
  avatarUrl: string | null;
}

export interface GroupAvatarLayout {
  kind: GroupAvatarKind;
  cells: GroupAvatarCell[];
  /** `+N` on the 4th cell of `grid_more`: members not shown (`total - 3`). */
  extra: number;
}

/** Members a group collage can come from: `memberAvatars`, else `participants`. */
export function groupMemberSample(item: Pick<InboxItem, "memberAvatars" | "participants">): ConversationMemberAvatar[] {
  if (item.memberAvatars && item.memberAvatars.length > 0) return item.memberAvatars;
  return (item.participants ?? []).map((p) => ({ displayName: p.displayName ?? null, avatarUrl: p.avatarUrl ?? null }));
}

/** Total group members: `memberCount`, else `participantCount`, else the sample size. */
export function groupMemberTotal(
  item: Pick<InboxItem, "memberAvatars" | "participants" | "memberCount" | "participantCount">,
): number {
  const sample = groupMemberSample(item).length;
  return Math.max(item.memberCount ?? item.participantCount ?? sample, sample);
}

/** The Zalo Desktop group collage: 0 members = initials, 1 single, 2 overlapping pair, 3-4 a 2x2 grid, more = 3 + "+N". */
export function groupAvatarLayout(members: readonly ConversationMemberAvatar[], total: number): GroupAvatarLayout {
  const cell = (m: ConversationMemberAvatar): GroupAvatarCell => ({
    displayName: m.displayName ?? null,
    avatarUrl: m.avatarUrl ?? null,
  });
  const count = Math.max(total, members.length);
  if (members.length === 0) return { kind: "initials", cells: [], extra: 0 };
  if (count === 1 || members.length === 1) return { kind: "single", cells: [cell(members[0])], extra: 0 };
  if (count === 2) return { kind: "pair", cells: members.slice(0, 2).map(cell), extra: 0 };
  if (count <= 4) return { kind: "grid", cells: members.slice(0, 4).map(cell), extra: 0 };
  return { kind: "grid_more", cells: members.slice(0, 3).map(cell), extra: count - 3 };
}

// ---- Components ----

export interface AvatarCircleProps {
  size: number;
  /** Name for the initials fallback. */
  name: string | null | undefined;
  /** Photo URL; empty, unsafe or failed falls back to initials. */
  url: string | null | undefined;
  /** Seed of the pastel tone; defaults to the name. */
  seed?: string | null;
  testID?: string;
  /** Extra classes (border/ring around overlapping circles). */
  class?: string;
}

/** One round avatar: the photo, or initials on a deterministic pastel tone when it is empty or failed to load. */
export function AvatarCircle(props: AvatarCircleProps) {
  const photo = () => usableAvatarUrl(props.url);
  const tone = () => avatarTone(props.seed ?? props.name);
  const size = () => props.size;
  return (
    <View
      testID={props.testID}
      style={{ width: size(), height: size() }}
      class={`shrink-0 select-none items-center justify-center overflow-hidden rounded-full ${photo() === null ? tone().bg : "bg-inset"} ${props.class ?? ""}`}
    >
      <If when={photo() !== null}>
        <Image
          testID={props.testID ? `${props.testID}-img` : undefined}
          src={photo() ?? ""}
          style={{ width: size(), height: size(), objectFit: "cover" }}
          class="rounded-full"
          onError={() => markAvatarFailed(photo() ?? "")}
        />
      </If>
      <If when={photo() === null}>
        <Text
          testID={props.testID ? `${props.testID}-initials` : undefined}
          style={{ fontSize: Math.max(9, Math.round(size() * 0.4)) }}
          class={`select-none font-semibold leading-none ${tone().fg}`}
        >
          {avatarInitials(props.name)}
        </Text>
      </If>
    </View>
  );
}

export interface ConversationAvatarProps {
  /** The inbox row or the open conversation. */
  item: () => InboxItem;
  /** 40 in the inbox list, 36 in the chat header. */
  size?: number;
  testID?: string;
}

function isGroupItem(item: InboxItem): boolean {
  return item.kind === "group" || item.kind === "newsletter" || item.replyTargets.some((t) => t.conversationKind === "group");
}

/**
 * Zalo-style conversation avatar: a customer or stranger shows their round photo (or initials); a group shows
 * its own photo or a collage of its members' avatars.
 */
export function ConversationAvatar(props: ConversationAvatarProps) {
  const size = () => props.size ?? 40;
  const group = () => isGroupItem(props.item());
  const ownPhoto = () => usableAvatarUrl(props.item().avatarUrl);
  const layout = (): GroupAvatarLayout =>
    groupAvatarLayout(groupMemberSample(props.item()), groupMemberTotal(props.item()));
  const showCollage = () => group() && ownPhoto() === null && layout().kind !== "initials" && layout().kind !== "single";
  const tid = () => props.testID ?? "conversation-avatar";
  const mini = () => Math.floor(size() / 2);
  const pairSize = () => Math.round(size() * 0.66);
  const cellAt = (i: number): GroupAvatarCell => layout().cells[i] ?? { displayName: null, avatarUrl: null };

  return (
    <View testID={tid()} style={{ width: size(), height: size() }} class="relative shrink-0 select-none">
      {/* 1:1, or a group without a collage: one round avatar (own photo, a lone member, or the group's initials) */}
      <If when={!showCollage()}>
        <AvatarCircle
          size={size()}
          testID={`${tid()}-main`}
          name={group() && layout().kind === "single" && ownPhoto() === null ? (cellAt(0).displayName ?? props.item().title) : props.item().title}
          url={group() && ownPhoto() === null && layout().kind === "single" ? cellAt(0).avatarUrl : props.item().avatarUrl}
          seed={props.item().key}
        />
      </If>

      {/* Two members: overlapping circles on the diagonal */}
      <If when={showCollage() && layout().kind === "pair"}>
        <View testID={`${tid()}-pair`} style={{ width: size(), height: size() }}>
          <View style={{ position: "absolute", left: 0, top: 0 }}>
            <AvatarCircle size={pairSize()} testID={`${tid()}-cell-0`} name={cellAt(0).displayName} url={cellAt(0).avatarUrl} class="border-2 border-panel" />
          </View>
          <View style={{ position: "absolute", right: 0, bottom: 0 }}>
            <AvatarCircle size={pairSize()} testID={`${tid()}-cell-1`} name={cellAt(1).displayName} url={cellAt(1).avatarUrl} class="border-2 border-panel" />
          </View>
        </View>
      </If>

      {/* Exactly 3 members (Zalo Desktop): one circle centred on top, two below; no 4th cell, so no "?" placeholder */}
      <If when={showCollage() && layout().kind === "grid" && layout().cells.length === 3}>
        <View testID={`${tid()}-grid`} style={{ width: size(), height: size() }}>
          <View class="items-center">
            <AvatarCircle size={mini()} testID={`${tid()}-cell-0`} name={cellAt(0).displayName} url={cellAt(0).avatarUrl} />
          </View>
          <View class="flex-row">
            <AvatarCircle size={mini()} testID={`${tid()}-cell-1`} name={cellAt(1).displayName} url={cellAt(1).avatarUrl} />
            <AvatarCircle size={mini()} testID={`${tid()}-cell-2`} name={cellAt(2).displayName} url={cellAt(2).avatarUrl} />
          </View>
        </View>
      </If>

      {/* 4 members: a 2x2 grid of mini circles. More than 4: 3 circles and the 4th cell is "+N" */}
      <If when={showCollage() && ((layout().kind === "grid" && layout().cells.length >= 4) || layout().kind === "grid_more")}>
        <View testID={`${tid()}-grid`} style={{ width: size(), height: size() }} class="flex-row flex-wrap">
          <AvatarCircle size={mini()} testID={`${tid()}-cell-0`} name={cellAt(0).displayName} url={cellAt(0).avatarUrl} />
          <AvatarCircle size={mini()} testID={`${tid()}-cell-1`} name={cellAt(1).displayName} url={cellAt(1).avatarUrl} />
          <AvatarCircle size={mini()} testID={`${tid()}-cell-2`} name={cellAt(2).displayName} url={cellAt(2).avatarUrl} />
          <If when={layout().kind === "grid"}>
            <AvatarCircle size={mini()} testID={`${tid()}-cell-3`} name={cellAt(3).displayName} url={cellAt(3).avatarUrl} />
          </If>
          <If when={layout().kind === "grid_more"}>
            <View
              testID={`${tid()}-more`}
              style={{ width: mini(), height: mini() }}
              class="shrink-0 items-center justify-center rounded-full bg-inset"
            >
              <Text
                style={{ fontSize: Math.max(8, Math.round(size() * 0.26)) }}
                class="select-none font-semibold leading-none tabular-nums text-ink-secondary"
              >
                {`+${layout().extra > 99 ? "99" : String(layout().extra)}`}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

export interface SenderAvatarProps {
  name: string | null | undefined;
  url: string | null | undefined;
  /** Stable seed of the pastel tone (the sender's identity id or name). */
  seed?: string | null;
  size?: number;
  onPress?: () => void;
  testID?: string;
}

/** The 28px avatar left of an incoming group message; pressing it opens the sender's profile like their name does. */
export function SenderAvatar(props: SenderAvatarProps) {
  const size = () => props.size ?? 28;
  return (
    <Base
      testID={props.testID}
      accessibilityLabel={`Xem thông tin ${props.name ?? ""}`}
      onPress={() => props.onPress?.()}
      class={`shrink-0 rounded-full cursor-pointer disabled:cursor-default ${FOCUS}`}
    >
      <AvatarCircle
        size={size()}
        testID={props.testID ? `${props.testID}-circle` : undefined}
        name={props.name}
        url={props.url}
        seed={props.seed ?? props.name}
      />
    </Base>
  );
}
