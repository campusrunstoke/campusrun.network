/**
 * The pass designer's document model and renderer. Browser-only rendering (Canvas 2D),
 * but the types and constants are shared with the API for validation.
 *
 * One render function draws both the on-screen artboard and the exported PNG, so what
 * you see while editing is pixel-for-pixel what ships. Coordinates are in artboard
 * pixels (the exported image size), never screen pixels.
 */

/**
 * The poster comes in two sizes.
 *   legacy — the original 1125×1755 image. Every pass designed before the iOS 27 board
 *            existed is on it, and stays on it until someone converts it.
 *   exact  — Apple's poster artwork size, 358×448pt, drawn at @3x (1074×1344). The @2x
 *            (716×896) and @1x (358×448) images are scaled from it on the server.
 */
export const POSTER_BOARDS = {
  legacy: { w: 1125, h: 1755 },
  exact: { w: 1074, h: 1344 },
} as const;
export type PosterBoard = keyof typeof POSTER_BOARDS;
export const isPosterBoard = (v: unknown): v is PosterBoard => v === "legacy" || v === "exact";
/** The smaller renditions of the exact board, as pass files. */
export const POSTER_EXACT_2X = { w: 716, h: 896 } as const;
export const POSTER_EXACT_1X = { w: 358, h: 448 } as const;

/** The older-iPhone banner: the classic coupon strip (@3x). One size, always. */
export const BANNER_BOARD = { w: 1125, h: 432 } as const;

export const ARTBOARD_LABELS = { poster: "iOS 27 poster", banner: "Older iPhones (banner)" } as const;
export type ArtboardKey = keyof typeof ARTBOARD_LABELS;

/** An artboard's exported image size, in pixels. Layer coordinates are in these pixels. */
export function boardSize(key: ArtboardKey, posterBoard: PosterBoard): { w: number; h: number } {
  return key === "poster" ? POSTER_BOARDS[posterBoard] : BANNER_BOARD;
}

export type Zone = { x: number; y: number; w: number; h: number; label: string };

/**
 * Guides drawn over the poster while designing. None of it is exported.
 *
 * legacy: where Apple's logo sat, measured from passes on a phone.
 *
 * exact: taken from Apple's published sizes, NOT yet checked on a phone on this board —
 * each number below is one constant so it can be corrected after a device test.
 *   • inset — keep wording and faces inside this line (6% of each edge).
 *   • logo  — primaryLogo's box: at most 126×30pt (378×90 here), top-left, 16pt in.
 * Apple's own text, and the strip it sits on along the bottom, are drawn by the designer's
 * AppleTextOverlay from the wording itself, so they need no numbers here.
 */
export const POSTER_GUIDES: Record<PosterBoard, { inset: number; logo: Zone }> = {
  legacy: { inset: 0, logo: { x: 0, y: 0, w: 640, h: 230, label: "Logo" } },
  exact: { inset: 0.06, logo: { x: 48, y: 48, w: 378, h: 90, label: "Logo · up to 126×30pt" } },
};

export type Fill =
  | { type: "solid"; color: string }
  | { type: "linear"; from: string; to: string; angle: number }; // angle in degrees, 180 = top→bottom

type Base = { id: string; x: number; y: number; opacity: number; hidden?: boolean; name?: string };
export type ImageLayer = Base & { type: "image"; assetId: string; w: number; h: number };
export type TextLayer = Base & {
  type: "text";
  text: string;
  font: string; // a system family, or "asset:<id>" for an uploaded font
  size: number;
  weight: number;
  color: string;
  align: "left" | "center" | "right";
  lineHeight: number; // multiple of size
  letterSpacing: number; // px
  glow: { color: string; blur: number } | null;
};
/** The soft radial "spark" most brand art leans on. x/y is the centre. */
export type GlowLayer = Base & { type: "glow"; r: number; inner: string; mid: string };
export type Layer = ImageLayer | TextLayer | GlowLayer;

export type Artboard = { background: Fill; layers: Layer[] };
export type Design = {
  version: 1;
  // The size the poster layers are laid out for. Absent = "legacy", which is every design
  // saved before the exact board existed.
  posterBoard?: PosterBoard;
  poster: Artboard;
  banner: Artboard;
  logoAssetId: string | null;
  fonts: { assetId: string; name: string }[];
};

export const SYSTEM_FONTS = [
  "Helvetica Neue",
  "Futura",
  "Avenir Next",
  "Arial Black",
  "Georgia",
  "Courier New",
] as const;

export const designBoard = (design: Pick<Design, "posterBoard"> | null | undefined): PosterBoard =>
  design?.posterBoard === "exact" ? "exact" : "legacy";

export const emptyDesign = (bg = "#003B5C", posterBoard: PosterBoard = "legacy"): Design => ({
  version: 1,
  ...(posterBoard === "exact" ? { posterBoard } : {}),
  poster: { background: { type: "solid", color: bg }, layers: [] },
  banner: { background: { type: "solid", color: bg }, layers: [] },
  logoAssetId: null,
  fonts: [],
});

/**
 * Move a legacy poster design onto the exact board. Nothing is stretched: the whole old
 * canvas is scaled by one factor so it fits inside the new one, and centred. Every layer
 * keeps its proportions and its place relative to the others; the background fill simply
 * covers the new canvas. The new board is wider for its height, so the art ends up with
 * room at the sides — the designer is told to check the layers against the guides.
 * The banner and everything else in the design are untouched. Exact designs come back as is.
 */
export function convertPosterToExact(design: Design): Design {
  if (designBoard(design) === "exact") return design;
  const from = POSTER_BOARDS.legacy, to = POSTER_BOARDS.exact;
  const s = Math.min(to.w / from.w, to.h / from.h);
  const ox = (to.w - from.w * s) / 2, oy = (to.h - from.h * s) / 2;
  const px = (v: number) => Math.round(v * s);
  const layers = design.poster.layers.map((l): Layer => {
    const at = { x: Math.round(l.x * s + ox), y: Math.round(l.y * s + oy) };
    if (l.type === "image") return { ...l, ...at, w: Math.max(1, px(l.w)), h: Math.max(1, px(l.h)) };
    if (l.type === "glow") return { ...l, ...at, r: Math.max(1, px(l.r)) };
    return {
      ...l,
      ...at,
      size: Math.max(4, px(l.size)),
      letterSpacing: Math.round(l.letterSpacing * s * 100) / 100,
      glow: l.glow ? { ...l.glow, blur: Math.round(l.glow.blur * s) } : null,
    };
  });
  return { ...design, posterBoard: "exact", poster: { ...design.poster, layers } };
}

export const fontFamily = (font: string) =>
  font.startsWith("asset:") ? `"cr-${font.slice(6)}"` : `"${font}", sans-serif`;

export const newId = () => Math.random().toString(36).slice(2, 10);

/* ------------------------------------------------------------------------------ */

type Ctx = CanvasRenderingContext2D;
export type Bounds = { x: number; y: number; w: number; h: number };

function setFont(ctx: Ctx, l: TextLayer) {
  ctx.font = `${l.weight} ${l.size}px ${fontFamily(l.font)}`;
  // letterSpacing is Canvas 2D in Chrome 99+/Safari 17+; harmless where unsupported.
  (ctx as Ctx & { letterSpacing?: string }).letterSpacing = `${l.letterSpacing}px`;
}

/** Text box bounds, measured with the same font the renderer uses. */
export function textBounds(ctx: Ctx, l: TextLayer): Bounds {
  setFont(ctx, l);
  const lines = l.text.split("\n");
  const w = Math.max(1, ...lines.map((s) => ctx.measureText(s).width));
  const h = Math.max(1, lines.length * l.size * l.lineHeight);
  const x = l.align === "left" ? l.x : l.align === "center" ? l.x - w / 2 : l.x - w;
  return { x, y: l.y, w, h };
}

export function layerBounds(ctx: Ctx, l: Layer): Bounds {
  if (l.type === "image") return { x: l.x, y: l.y, w: l.w, h: l.h };
  if (l.type === "glow") return { x: l.x - l.r, y: l.y - l.r, w: l.r * 2, h: l.r * 2 };
  return textBounds(ctx, l);
}

function paintFill(ctx: Ctx, fill: Fill, w: number, h: number) {
  if (fill.type === "solid") {
    ctx.fillStyle = fill.color;
  } else {
    // Gradient line through the centre at the given angle (CSS convention: 180° = downward).
    const a = ((fill.angle - 90) * Math.PI) / 180;
    const len = Math.abs(w * Math.cos(a)) + Math.abs(h * Math.sin(a));
    const cx = w / 2, cy = h / 2, dx = (Math.cos(a) * len) / 2, dy = (Math.sin(a) * len) / 2;
    const g = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
    g.addColorStop(0, fill.from);
    g.addColorStop(1, fill.to);
    ctx.fillStyle = g;
  }
  ctx.fillRect(0, 0, w, h);
}

/**
 * Draw an artboard at artboard resolution. `images` maps assetId → a loaded image; a
 * layer whose image isn't loaded yet is skipped (the editor redraws once it arrives).
 */
export function renderArtboard(
  ctx: Ctx,
  { w, h }: { w: number; h: number },
  board: Artboard,
  images: Map<string, CanvasImageSource>,
) {
  ctx.save();
  ctx.clearRect(0, 0, w, h);
  paintFill(ctx, board.background, w, h);
  for (const l of board.layers) {
    if (l.hidden) continue;
    ctx.save();
    ctx.globalAlpha = l.opacity;
    if (l.type === "image") {
      const img = images.get(l.assetId);
      if (img) ctx.drawImage(img, l.x, l.y, l.w, l.h);
    } else if (l.type === "glow") {
      // Brand "spark": white core, coloured middle, fading to nothing at the edge.
      const g = ctx.createRadialGradient(l.x, l.y, 0, l.x, l.y, l.r);
      g.addColorStop(0, "#ffffff");
      g.addColorStop(0.07, l.inner);
      g.addColorStop(0.5, l.mid);
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.fillRect(l.x - l.r, l.y - l.r, l.r * 2, l.r * 2);
    } else {
      setFont(ctx, l);
      ctx.textAlign = l.align;
      ctx.textBaseline = "top";
      ctx.fillStyle = l.color;
      const lines = l.text.split("\n");
      const draw = () => lines.forEach((s, i) => ctx.fillText(s, l.x, l.y + i * l.size * l.lineHeight));
      if (l.glow && l.glow.blur > 0) {
        // Neon glow: two blurred passes under a crisp one.
        ctx.shadowColor = l.glow.color;
        ctx.shadowBlur = l.glow.blur;
        draw();
        draw();
        ctx.shadowBlur = 0;
      }
      draw();
    }
    ctx.restore();
  }
  ctx.restore();
}
