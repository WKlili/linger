import { crc32, deflateSync, inflateSync } from "node:zlib";

import type { StatusTone } from "./status.js";

// Draws the tray icon for a status from the Linger logo at 16 and 32 px,
// so there are no binary assets per state. macOS gets a monochrome template
// image of the L and dot, with an error badge cut into the corner only for
// errors. Other platforms get the logo on its dark tile, which reads on both
// light and dark panels, with a coloured status dot.

export interface TrayArtwork {
  // The black L and dot on transparency, exported for template rendering.
  readonly mark: Buffer;
  // The logo on its dark tile (apps/assets/logo/web favicon), as a PNG.
  readonly tile: Buffer;
}

export interface TrayIconSpec {
  readonly tone: StatusTone;
  readonly size: number;
  readonly template: boolean;
  readonly artwork: TrayArtwork;
  // Animation frame for the busy state.
  readonly frame?: number;
  // Active Computer Use session: macOS switches to a non-template mark with a
  // vivid Linger purple indicator dot; other platforms switch the dot purple.
  readonly computerUseActive?: boolean;
  // Whether the macOS menu bar is currently dark so the non-template mark
  // renders white instead of ink black.
  readonly darkMenuBar?: boolean;
  // Non-stable build flavor accent painted at top-right so side-by-side tray
  // icons remain distinct without colliding with the bottom-right status/purple
  // Computer Use indicator.
  readonly flavorAccent?: "canary";
}

type Rgb = readonly [number, number, number];
type Shape = (x: number, y: number) => number; // signed distance, 16-unit grid

const WHITE: Rgb = [255, 255, 255];
const INK: Rgb = [0, 0, 0];
// Exact Linger purple tokens from the Chrome tab overlay palette.
const LINGER_PURPLE_LIGHT: Rgb = [138, 86, 214]; // #8A56D6
const LINGER_PURPLE_DARK: Rgb = [185, 142, 255]; // #B98EFF
const LINGER_PURPLE_TOP: Rgb = [165, 122, 242]; // #A57AF2
const LINGER_PURPLE_BOTTOM: Rgb = [122, 69, 208]; // #7A45D0
const LINGER_SHADOW_RIM: Rgb = [25, 10, 50];
// Warm canary amber tokens distinct from Linger purple Computer Use indicators.
const CANARY_AMBER_LIGHT: Rgb = [217, 119, 6]; // #D97706
const CANARY_AMBER_DARK: Rgb = [251, 191, 36]; // #FBBF24
const CANARY_AMBER_TILE: Rgb = [245, 158, 11]; // #F59E0B
const CANARY_SHADOW_RIM: Rgb = [36, 22, 4];
const DOT: Record<StatusTone, Rgb> = {
  online: [47, 158, 68],
  busy: [238, 110, 40],
  offline: [140, 140, 140],
  error: [217, 45, 32],
  setup: [140, 140, 140],
};

const roundedRect =
  (x0: number, y0: number, x1: number, y1: number, r: number): Shape =>
  (x, y) => {
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const qx = Math.abs(x - cx) - (x1 - x0) / 2 + r;
    const qy = Math.abs(y - cy) - (y1 - y0) / 2 + r;
    return (
      Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
      Math.min(Math.max(qx, qy), 0) -
      r
    );
  };
const circle =
  (cx: number, cy: number, r: number): Shape =>
  (x, y) =>
    Math.hypot(x - cx, y - cy) - r;
const union =
  (...shapes: Shape[]): Shape =>
  (x, y) =>
    Math.min(...shapes.map((s) => s(x, y)));

// The badge sits bottom right; the mark is cut away around it.
const BADGE_X = 12.6;
const BADGE_Y = 12.6;
const badgeClearance = circle(BADGE_X, BADGE_Y, 3.6);
// Flavor indicator sits top right, disjoint from the bottom-right status dot.
const CANARY_X = 13.0;
const CANARY_Y = 2.8;
const canaryClearance = circle(CANARY_X, CANARY_Y, 3.1);
const canaryHalo = circle(CANARY_X, CANARY_Y, 2.75);
const canaryCore = circle(CANARY_X, CANARY_Y, 2.15);
const badge = (tone: StatusTone): Shape | undefined => {
  if (tone === "error") {
    const disc = circle(BADGE_X, BADGE_Y, 2.8);
    const mark = union(
      roundedRect(BADGE_X - 0.55, 10.7, BADGE_X + 0.55, 13.2, 0.4),
      circle(BADGE_X, 14.2, 0.6),
    );
    return (x, y) => Math.max(disc(x, y), -mark(x, y));
  }
  return undefined;
};

const coverage = (shape: Shape, px: number, py: number, k: number): number => {
  let inside = 0;
  for (let sy = 0; sy < 4; sy++)
    for (let sx = 0; sx < 4; sx++)
      if (shape((px + (sx + 0.5) / 4) * k, (py + (sy + 0.5) / 4) * k) <= 0)
        inside += 1;
  return inside / 16;
};

export const renderTrayIcon = (spec: TrayIconSpec): Buffer => {
  const { size, tone, template, artwork } = spec;
  const k = 16 / size;
  const rgba = Buffer.alloc(size * size * 4);
  const paint = (i: number, color: Rgb, alpha: number): void => {
    if (alpha <= 0) return;
    const under = rgba[i + 3]! / 255;
    const out = alpha + under * (1 - alpha);
    for (let c = 0; c < 3; c++)
      rgba[i + c] = Math.round(
        (color[c]! * alpha + rgba[i + c]! * under * (1 - alpha)) / out,
      );
    rgba[i + 3] = Math.round(out * 255);
  };

  if (template) {
    const mark = decodePng(artwork.mark, size);
    const hasCanary = spec.flavorAccent === "canary";
    if (spec.computerUseActive || hasCanary) {
      // Non-template macOS menu bar icon: crisp white (dark menu bar) or ink
      // black (light menu bar) Linger mark with an optional amber Canary pip at
      // top right and/or vivid Linger purple Computer Use dot at bottom right.
      const dark = Boolean(spec.darkMenuBar);
      const markColor = dark ? WHITE : INK;
      const status = spec.computerUseActive ? undefined : badge(tone);
      const markAlpha =
        !spec.computerUseActive && (tone === "offline" || tone === "setup")
          ? 0.45
          : 1;
      const purple = dark ? LINGER_PURPLE_DARK : LINGER_PURPLE_LIGHT;
      const glowAlpha = dark ? 0.34 : 0.4;
      const purpleHaloColor = dark ? LINGER_SHADOW_RIM : WHITE;
      const purpleHaloAlpha = dark ? 0.65 : 0.92;
      const dotGlow = circle(BADGE_X, BADGE_Y, 3.6);
      const dotHalo = circle(BADGE_X, BADGE_Y, 2.95);
      const dotCore = circle(BADGE_X, BADGE_Y, 2.35);
      const purpleClearance = circle(BADGE_X, BADGE_Y, 3.5);
      const amber = dark ? CANARY_AMBER_DARK : CANARY_AMBER_LIGHT;
      const amberHaloColor = dark ? CANARY_SHADOW_RIM : WHITE;
      const amberHaloAlpha = dark ? 0.72 : 0.92;
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const i = (y * size + x) * 4;
          let cut = 1;
          if (spec.computerUseActive)
            cut *= 1 - coverage(purpleClearance, x, y, k);
          else if (status) cut *= 1 - coverage(badgeClearance, x, y, k);
          if (hasCanary) cut *= 1 - coverage(canaryClearance, x, y, k);
          paint(i, markColor, (mark[i + 3]! / 255) * cut * markAlpha);
          if (spec.computerUseActive) {
            paint(i, purple, coverage(dotGlow, x, y, k) * glowAlpha);
            paint(
              i,
              purpleHaloColor,
              coverage(dotHalo, x, y, k) * purpleHaloAlpha,
            );
            paint(i, purple, coverage(dotCore, x, y, k));
          } else if (status) {
            paint(i, markColor, coverage(status, x, y, k));
          }
          if (hasCanary) {
            paint(
              i,
              amberHaloColor,
              coverage(canaryHalo, x, y, k) * amberHaloAlpha,
            );
            paint(i, amber, coverage(canaryCore, x, y, k));
          }
        }
      return encodePng(size, rgba);
    }
    // Template images carry state in shape and alpha only.
    const status = badge(tone);
    const alpha = tone === "offline" || tone === "setup" ? 0.45 : 1;
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const cut = status ? 1 - coverage(badgeClearance, x, y, k) : 1;
        paint(i, INK, (mark[i + 3]! / 255) * cut * alpha);
        if (status) paint(i, INK, coverage(status, x, y, k));
      }
    return encodePng(size, rgba);
  }

  // The logo tile with rounded corners; the dot colour carries the state.
  const tile = decodePng(artwork.tile, size);
  const corners = roundedRect(0, 0, 16, 16, 3);
  const dotRing = circle(12.8, 12.8, 3.5);
  const dotRadius = spec.computerUseActive
    ? 2.6
    : tone === "busy"
      ? [1.9, 2.3, 2.7][(spec.frame ?? 0) % 3]!
      : 2.6;
  const dotColor = spec.computerUseActive ? LINGER_PURPLE_LIGHT : DOT[tone];
  const dot = circle(12.8, 12.8, dotRadius);
  const hasCanary = spec.flavorAccent === "canary";
  const tileCanaryRing = circle(CANARY_X, CANARY_Y, 3.1);
  const tileCanaryDot = circle(CANARY_X, CANARY_Y, 2.2);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const color: Rgb = [tile[i]!, tile[i + 1]!, tile[i + 2]!];
      paint(i, color, (tile[i + 3]! / 255) * coverage(corners, x, y, k));
      paint(i, WHITE, coverage(dotRing, x, y, k));
      paint(i, dotColor, coverage(dot, x, y, k));
      if (hasCanary) {
        paint(i, WHITE, coverage(tileCanaryRing, x, y, k));
        paint(i, CANARY_AMBER_TILE, coverage(tileCanaryDot, x, y, k));
      }
    }
  return encodePng(size, rgba);
};

// Renders the circular Linger purple badge icon used beside the Computer Use
// tray submenu item, using the #A57AF2 -> #7A45D0 gradient, crisp white rim,
// and a clean white screen-and-agent silhouette inside.
export function renderComputerUseBadgeIcon(size: number): Buffer {
  const k = 16 / size;
  const rgba = Buffer.alloc(size * size * 4);
  const paint = (i: number, color: Rgb, alpha: number): void => {
    if (alpha <= 0) return;
    const under = rgba[i + 3]! / 255;
    const out = alpha + under * (1 - alpha);
    for (let c = 0; c < 3; c++)
      rgba[i + c] = Math.round(
        (color[c]! * alpha + rgba[i + c]! * under * (1 - alpha)) / out,
      );
    rgba[i + 3] = Math.round(out * 255);
  };

  const outerRim = circle(8, 8, 7.3);
  const innerDisc = circle(8, 8, 6.2);
  const screenOuter = roundedRect(4.3, 4.6, 11.7, 9.8, 1.1);
  const screenInner = roundedRect(5.3, 5.6, 10.7, 8.8, 0.5);
  const screenFrame: Shape = (x, y) =>
    Math.max(screenOuter(x, y), -screenInner(x, y));
  const standNeck = roundedRect(7.45, 9.6, 8.55, 11.3, 0.35);
  const standBase = roundedRect(6.0, 10.9, 10.0, 11.8, 0.4);
  const agentDot = circle(8.0, 7.2, 1.05);
  const glyph = union(screenFrame, standNeck, standBase, agentDot);

  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const t = Math.min(1, Math.max(0, ((x + 0.5) * k + (y + 0.5) * k) / 32));
      const grad: Rgb = [
        Math.round(
          LINGER_PURPLE_TOP[0] +
            (LINGER_PURPLE_BOTTOM[0] - LINGER_PURPLE_TOP[0]) * t,
        ),
        Math.round(
          LINGER_PURPLE_TOP[1] +
            (LINGER_PURPLE_BOTTOM[1] - LINGER_PURPLE_TOP[1]) * t,
        ),
        Math.round(
          LINGER_PURPLE_TOP[2] +
            (LINGER_PURPLE_BOTTOM[2] - LINGER_PURPLE_TOP[2]) * t,
        ),
      ];
      paint(i, WHITE, coverage(outerRim, x, y, k));
      paint(i, grad, coverage(innerDisc, x, y, k));
      paint(i, WHITE, coverage(glyph, x, y, k));
    }
  return encodePng(size, rgba);
}

// Reads the 8-bit RGBA, non-interlaced PNGs the logo export writes.
export const decodePng = (png: Buffer, size: number): Buffer => {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== size || height !== size || png[24] !== 8 || png[25] !== 6)
    throw new Error(`Tray artwork must be a ${size} px 8-bit RGBA PNG.`);
  if (png[28] !== 0) throw new Error("Tray artwork must not be interlaced.");
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT")
      data.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const rows = inflateSync(Buffer.concat(data));
  const stride = size * 4;
  const out = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    const filter = rows[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const raw = rows[y * (stride + 1) + 1 + x]!;
      const a = x >= 4 ? out[y * stride + x - 4]! : 0;
      const b = y > 0 ? out[(y - 1) * stride + x]! : 0;
      const c = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4]! : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const predicted = [
        0,
        a,
        b,
        (a + b) >> 1,
        pa <= pb && pa <= pc ? a : pb <= pc ? b : c,
      ][filter];
      if (predicted === undefined)
        throw new Error(`Unknown PNG filter ${filter}.`);
      out[y * stride + x] = (raw + predicted) & 0xff;
    }
  }
  return out;
};

const chunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

export const encodePng = (size: number, rgba: Buffer): Buffer => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++)
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};
