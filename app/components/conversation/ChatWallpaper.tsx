import { Canvas, Path2D, token, untracked, View, type CanvasRenderingContext2D } from "nsh";
import { chatPattern } from "../../stores/uiPrefs";

/**
 * B2B / business / tech doodle wallpaper for the chat area (RS #412).
 *
 * One seamless 420 x 420 tile of thin line-art motifs (AI and automation, CRM and sales, finance, logistics,
 * manufacturing, retail, healthcare...) drawn on a soft diagonal gradient. Every colour is a theme token
 * (`chat-wall-*`, `chat-doodle-*`), so Daylight and Midnight switch it reactively. It is a static,
 * non-interactive layer: `pointerEvents="none"`.
 */

export const CHAT_WALLPAPER_TILE = 420;
/** The tile is a 7 x 7 grid of 60-point cells; each holds one motif, so nothing crosses the tile edge (seamless). */
const CELL = 60;
const GRID = CHAT_WALLPAPER_TILE / CELL;
/** Motifs are authored in a 48 x 48 box. */
const MOTIF_BOX = 48;
const MOTIF_SCALE = 0.86;
const LINE_WIDTH = 1.4;

/** A closed circle as SVG path data. */
function circle(cx: number, cy: number, r: number): string {
  return `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
}

export interface WallpaperMotif {
  id: string;
  group: "tech" | "sales" | "industry";
  /** SVG path data in a 48 x 48 box. */
  d: string;
  /** Drawn in the accent doodle colour instead of the ink one. */
  accent?: boolean;
}

export const CHAT_WALLPAPER_MOTIFS: readonly WallpaperMotif[] = [
  // Tech / AI / automation
  {
    id: "neural-network",
    group: "tech",
    accent: true,
    d: `${circle(8, 12, 3)}${circle(8, 24, 3)}${circle(8, 36, 3)}${circle(24, 8, 3)}${circle(24, 24, 3)}${circle(24, 40, 3)}${circle(40, 24, 3)}M11 12L21 8M11 12L21 24M11 24L21 24M11 36L21 24M11 36L21 40M11 24L21 8M27 8L37 24M27 24L37 24M27 40L37 24`,
  },
  {
    id: "cpu-chip",
    group: "tech",
    d: "M14 12h20a2 2 0 0 1 2 2v20a2 2 0 0 1-2 2H14a2 2 0 0 1-2-2V14a2 2 0 0 1 2-2zM20 20h8v8h-8zM18 6v6M24 6v6M30 6v6M18 36v6M24 36v6M30 36v6M6 18h6M6 24h6M6 30h6M36 18h6M36 24h6M36 30h6",
  },
  {
    id: "cloud-sync",
    group: "tech",
    d: "M14 36a9 9 0 0 1-1-17.9A11 11 0 0 1 34 15a10 10 0 0 1 1 21zM19 27l5-5 5 5M24 22v11",
  },
  { id: "code-tags", group: "tech", accent: true, d: "M16 14L6 24l10 10M32 14l10 10-10 10M28 10L20 38" },
  {
    id: "api-webhook",
    group: "tech",
    d: `${circle(24, 11, 5)}${circle(10, 35, 5)}${circle(38, 35, 5)}M24 16L12 31M24 16l12 15M15 35h18`,
  },
  {
    id: "shield-check",
    group: "tech",
    accent: true,
    d: "M24 5l14 5v12c0 9-6 16-14 20C16 38 10 31 10 22V10zM17 24l5 5 9-10",
  },
  {
    id: "server-rack",
    group: "tech",
    d: "M8 8h32v10H8zM8 21h32v10H8zM8 34h32v8H8zM14 13h.01M14 26h.01M14 38h.01M22 13h14M22 26h14M22 38h14",
  },
  {
    id: "laptop-analytics",
    group: "tech",
    d: "M10 10h28v22H10zM4 38h40M6 38l2-6h32l2 6M16 26l6-7 5 4 7-9",
  },
  {
    id: "robot",
    group: "tech",
    accent: true,
    d: `M12 16h24v20H12z${circle(19, 25, 2)}${circle(29, 25, 2)}${circle(24, 8, 2)}M24 10v6M19 31h10M8 22v8M40 22v8`,
  },
  {
    id: "gear",
    group: "tech",
    d: `${circle(24, 24, 6)}${circle(24, 24, 13)}M24 6v5M24 37v5M6 24h5M37 24h5M11 11l3.5 3.5M33.5 33.5L37 37M37 11l-3.5 3.5M14.5 33.5L11 37`,
  },
  { id: "globe", group: "tech", d: `${circle(24, 24, 16)}M8 24h32M24 8c-7 5-7 27 0 32M24 8c7 5 7 27 0 32` },
  {
    id: "database",
    group: "tech",
    d: "M8 12c0-3 7-5 16-5s16 2 16 5-7 5-16 5-16-2-16-5zM8 12v24c0 3 7 5 16 5s16-2 16-5V12M8 24c0 3 7 5 16 5s16-2 16-5",
  },
  {
    id: "lock",
    group: "tech",
    d: "M12 22h24v18H12zM17 22v-6a7 7 0 0 1 14 0v6M24 29v4",
  },
  {
    id: "rocket-startup",
    group: "tech",
    accent: true,
    d: `M24 4c8 5 12 14 10 24H14C12 18 16 9 24 4z${circle(24, 17, 3)}M14 28l-6 6 8-1M34 28l6 6-8-1M24 28v8`,
  },
  {
    id: "idea-bulb",
    group: "tech",
    d: "M24 6a12 12 0 0 0-7 22c1 2 1 4 1 6h12c0-2 0-4 1-6A12 12 0 0 0 24 6zM20 40h8M21 44h6",
  },
  { id: "qr-code", group: "tech", d: "M8 8h12v12H8zM28 8h12v12H28zM8 28h12v12H8zM12 12h4v4h-4zM32 12h4v4h-4zM12 32h4v4h-4zM28 28h4M36 28h4v4M28 36h4v4M40 40h.01" },

  // B2B sales / CRM / finance
  {
    id: "handshake",
    group: "sales",
    accent: true,
    d: "M4 20l8-6 8 3 6-3 10 5 8-1M4 20l6 14 8 5 6-4M44 19l-6 15-8 4M18 17l10 8-4 6-8-6zM26 31l5 4",
  },
  { id: "funnel", group: "sales", d: "M6 10h36L28 26v14l-8-4V26z" },
  {
    id: "bar-chart-growth",
    group: "sales",
    accent: true,
    d: "M8 30h6v12H8zM19 24h6v18h-6zM30 18h6v24h-6zM6 20l9-7 8 5 15-10M31 8h7v7",
  },
  { id: "kpi-target", group: "sales", d: `${circle(22, 26, 16)}${circle(22, 26, 9)}${circle(22, 26, 3)}M22 26L40 8M34 8h6v6` },
  {
    id: "contract-pen",
    group: "sales",
    d: "M12 5h18l8 8v20M30 5v8h8M12 5v37h16M18 22h14M18 29h8M30 42l11-11 4 4-11 11-5 1z",
  },
  {
    id: "briefcase",
    group: "sales",
    d: "M6 16h36v24H6zM18 16v-5h12v5M6 28h36M21 28v4h6v-4",
  },
  {
    id: "megaphone",
    group: "sales",
    accent: true,
    d: "M8 19v10l22 10V9zM8 19H5v10h3M13 31l3 10h6l-3-9M36 17v14M41 13v22",
  },
  { id: "bank", group: "sales", d: "M6 18L24 7l18 11zM10 22v14M19 22v14M29 22v14M38 22v14M6 40h36" },
  {
    id: "roi-coin",
    group: "sales",
    d: `${circle(24, 24, 16)}M29 18c-1-2-3-3-5-3-3 0-5 2-5 4s2 3 5 4 5 2 5 5-2 4-5 4c-3 0-5-1-6-3M24 11v4M24 33v4`,
  },
  {
    id: "deal-trophy",
    group: "sales",
    accent: true,
    d: "M16 8h16v10a8 8 0 0 1-16 0zM16 12H9v3a6 6 0 0 0 7 6M32 12h7v3a6 6 0 0 1-7 6M24 26v7M17 41h14M19 33h10v8H19z",
  },
  { id: "calendar", group: "sales", d: "M8 12h32v28H8zM8 21h32M16 7v8M32 7v8M16 29h.01M24 29h.01M32 29h.01M16 35h.01M24 35h.01" },
  { id: "clock", group: "sales", d: `${circle(24, 24, 16)}M24 14v10l7 4` },
  { id: "pie-chart", group: "sales", d: `${circle(24, 24, 16)}M24 24V8M24 24l12 12` },
  { id: "wallet-card", group: "sales", d: "M6 12h36v24H6zM6 20h36M12 30h8M32 30h4" },
  { id: "mail", group: "sales", d: "M6 12h36v26H6zM6 14l18 14 18-14" },
  {
    id: "team",
    group: "sales",
    d: `${circle(18, 15, 6)}M6 40c0-8 5-12 12-12s12 4 12 12M32 11a6 6 0 0 1 0 12M38 40c0-6-2-10-6-12`,
  },
  {
    id: "chat-chart",
    group: "sales",
    accent: true,
    d: "M8 10h32v22H22l-8 7v-7H8zM15 26v-5M21 26v-9M27 26v-6M33 26v-11",
  },

  // Multi-industry: logistics, manufacturing, energy, retail, healthcare, hospitality
  {
    id: "container-truck",
    group: "industry",
    d: `M4 12h26v22H4zM30 20h8l6 8v6H30z${circle(13, 37, 4)}${circle(37, 37, 4)}M10 18v10M17 18v10M24 18v10`,
  },
  {
    id: "port-crane",
    group: "industry",
    accent: true,
    d: "M10 42V8M4 42h24M10 8h32M10 14l16-6M36 8v10M30 18h12v9H30zM6 42h6",
  },
  {
    id: "cargo-ship",
    group: "industry",
    d: "M6 30h36l-5 9H11zM12 30v-8h8v8M22 30v-8h8v8M30 22h8v8M4 44c4 2 8-2 12 0s8 2 12 0 8-2 12 0",
  },
  { id: "anchor", group: "industry", d: `${circle(24, 9, 4)}M24 13v27M14 22h20M8 28c1 8 7 12 16 12s15-4 16-12` },
  { id: "airplane", group: "industry", accent: true, d: "M6 25l36-16-9 30-9-9-9 7v-9zM24 30L42 9" },
  { id: "package-box", group: "industry", d: "M24 6l16 8v20l-16 8-16-8V14zM8 14l16 8 16-8M24 22v20M16 10l16 8" },
  {
    id: "barcode",
    group: "industry",
    d: "M8 12v24M12 12v24M18 12v24M22 12v24M26 12v24M32 12v24M36 12v24M40 12v24M6 8h6M6 40h6M36 8h6M36 40h6",
  },
  {
    id: "factory",
    group: "industry",
    d: "M6 40V22l10 6V22l10 6V22l10 6V8h6v32zM6 40h36M13 34h4M23 34h4M33 34h4",
  },
  { id: "energy-bolt", group: "industry", accent: true, d: "M27 4L10 27h12l-2 17 18-25H25z" },
  {
    id: "solar-panel",
    group: "industry",
    d: "M10 14h30l4 18H4zM17 14l-2 18M25 14v18M33 14l2 18M6 23h36M25 32v8M17 40h16",
  },
  {
    id: "retail-store",
    group: "industry",
    d: "M6 18l3-10h30l3 10c0 3-3 5-6 5s-6-2-6-5c0 3-3 5-6 5s-6-2-6-5c0 3-3 5-6 5s-6-2-6-5zM10 25v15h28V25M20 40V30h8v10",
  },
  { id: "shopping-cart", group: "industry", d: `M4 8h6l5 22h22l4-17H12${circle(20, 38, 2)}${circle(34, 38, 2)}` },
  {
    id: "office-tower",
    group: "industry",
    d: "M14 42V6h20v36M8 42h32M20 13h.01M28 13h.01M20 21h.01M28 21h.01M20 29h.01M28 29h.01M22 42v-6h4v6",
  },
  {
    id: "support-headset",
    group: "industry",
    accent: true,
    d: "M8 28v-6a16 16 0 0 1 32 0v6M8 26h6v12H8zM34 26h6v12h-6zM40 38c0 4-4 6-10 6h-4",
  },
  { id: "medical-cross", group: "industry", d: "M18 6h12v12h12v12H30v12H18V30H6V18h12z" },
  {
    id: "coffee-cup",
    group: "industry",
    d: "M10 18h24v12a10 10 0 0 1-10 10h-4a10 10 0 0 1-10-10zM34 22h4a4 4 0 0 1 0 8h-4M16 6c-2 3 2 4 0 8M24 6c-2 3 2 4 0 8",
  },
  {
    id: "map-pin",
    group: "industry",
    d: `M24 43C16 34 12 28 12 22a12 12 0 0 1 24 0c0 6-4 12-12 21z${circle(24, 22, 4)}`,
  },
];

/** One `Path2D` per motif, built once at module load and shared by every redraw. */
const MOTIF_PATHS: readonly Path2D[] = CHAT_WALLPAPER_MOTIFS.map((m) => new Path2D(m.d));

interface Placement {
  motif: number;
  x: number;
  y: number;
  rotation: number;
}

/** A deterministic scatter: every cell gets a motif (a coprime stride mixes the groups), a small jitter and a tilt of -16..+16 degrees. */
const PLACEMENTS: readonly Placement[] = Array.from({ length: GRID * GRID }, (_, k) => {
  const col = k % GRID;
  const row = Math.floor(k / GRID);
  const jitterX = ((k * 17) % 9) - 4;
  const jitterY = ((k * 29) % 9) - 4;
  return {
    motif: (k * 5) % CHAT_WALLPAPER_MOTIFS.length,
    x: col * CELL + CELL / 2 + jitterX,
    y: row * CELL + CELL / 2 + jitterY,
    rotation: (((k * 37) % 33) - 16) * (Math.PI / 180),
  };
});

/** Draws the gradient and every tile that intersects the `width` x `height` viewport. Exported for tests. */
export function paintChatWallpaper(
  cx: CanvasRenderingContext2D,
  width: number,
  height: number,
  colors: { start: string; mid: string; end: string; ink: string; accent: string },
): number {
  const gradient = cx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, colors.start);
  gradient.addColorStop(0.5, colors.mid);
  gradient.addColorStop(1, colors.end);
  cx.fillStyle = gradient;
  cx.fillRect(0, 0, width, height);

  cx.lineWidth = LINE_WIDTH;
  cx.lineCap = "round";
  cx.lineJoin = "round";

  const tilesX = Math.ceil(width / CHAT_WALLPAPER_TILE);
  const tilesY = Math.ceil(height / CHAT_WALLPAPER_TILE);
  const reach = MOTIF_BOX * MOTIF_SCALE;
  let drawn = 0;
  // From -1 so a motif near a tile edge never leaves a bare strip at the top / left of the viewport.
  for (let ty = -1; ty <= tilesY; ty++) {
    for (let tx = -1; tx <= tilesX; tx++) {
      const originX = tx * CHAT_WALLPAPER_TILE;
      const originY = ty * CHAT_WALLPAPER_TILE;
      if (originX + CHAT_WALLPAPER_TILE < -reach || originX > width + reach) continue;
      if (originY + CHAT_WALLPAPER_TILE < -reach || originY > height + reach) continue;
      for (const place of PLACEMENTS) {
        const px = originX + place.x;
        const py = originY + place.y;
        if (px < -reach || px > width + reach || py < -reach || py > height + reach) continue;
        const motif = CHAT_WALLPAPER_MOTIFS[place.motif];
        cx.save();
        cx.translate(px, py);
        cx.rotate(place.rotation);
        cx.scale(MOTIF_SCALE, MOTIF_SCALE);
        cx.translate(-MOTIF_BOX / 2, -MOTIF_BOX / 2);
        cx.strokeStyle = motif.accent ? colors.accent : colors.ink;
        cx.stroke(MOTIF_PATHS[place.motif]);
        cx.restore();
        drawn++;
      }
    }
  }
  return drawn;
}

let wallpaperDraws = 0;
/** RS #454: how many times the wallpaper's `draw` ran (tests: typing, new messages and a conversation switch must not add one). */
export function chatWallpaperDrawCount(): number {
  return wallpaperDraws;
}

/**
 * The static doodle layer: put it first inside a `relative` container; it fills it and never takes a press.
 *
 * RS #454: it takes no props and `draw` reads exactly two things, the theme tokens (Daylight / Midnight) and the canvas
 * size (resize). The painting itself runs `untracked`, so a signal read by a future change in `paintChatWallpaper` can
 * never make a message, a keystroke or a conversation switch redraw ~1000 strokes in QuickJS.
 */
export function ChatWallpaper() {
  return (
    <>
      <If when={!chatPattern()}>
        <View testID="chat-flat-bg" style={{ pointerEvents: "none" }} class="pointer-events-none absolute inset-0 bg-app" />
      </If>
      <If when={chatPattern()}>
    <Canvas
      testID="chat-b2b-wallpaper"
      style={{ pointerEvents: "none" }}
      class="pointer-events-none absolute inset-0"
      draw={(cx, { width, height }) => {
        const colors = {
          start: token("chat-wall-start"),
          mid: token("chat-wall-mid"),
          end: token("chat-wall-end"),
          ink: token("chat-doodle-ink"),
          accent: token("chat-doodle-accent"),
        };
        wallpaperDraws += 1;
        untracked(() => paintChatWallpaper(cx, width, height, colors));
      }}
    />
      </If>
    </>
  );
}
