// Renders one Open Graph card: brand gradient, wordmark, and the page's own
// headline set in the display face. Every card on the site comes from here —
// the per-page cards the og-cards integration writes at build time, the
// changelog release cards served from an endpoint, and the committed
// site-wide fallback — so a layout change lands on all of them at once.
import { initWasm, Resvg, type ResvgRenderOptions } from "@resvg/resvg-wasm";
import { readFileSync } from "node:fs";

import { flutedGlassSvg } from "@stll/ui/fluted-glass-artwork";

import {
  CARD_FACES,
  type CardDirection,
  resolveLandingPath,
} from "./og-card-path";
import { fitHeadline } from "./og-card-text";

const WIDTH = 1200;
const HEIGHT = 630;
const MARGIN_X = 84;
/** Baseline of the last headline line; earlier lines stack upward from it. */
const HEADLINE_BASELINE = 450;
// The card is rasterised SVG, which no stylesheet reaches, so its two colours
// are named here: the headline ink and the wash over the background image.
const HEADLINE_INK = "#111827";
const BACKGROUND_WASH = "#F7FAFF";

type OgCardOptions = {
  headline: string;
  /** Small label opposite the wordmark; the changelog's version. */
  badge?: string;
  /** Writing direction, mirroring the page's own <html dir>. Defaults to ltr. */
  direction?: CardDirection;
};

/**
 * Truecolor PNG at maximum zlib level. The rays are soft gradients, and
 * palette quantization (Bun.Image, 128 or 256 colours) posterizes them into
 * visible contour bands; its dither option smears the headline instead of
 * hiding them.
 */
export const renderOgCard = async (options: OgCardOptions): Promise<Buffer> => {
  const direction = options.direction ?? "ltr";
  const background = await cardBackground(direction);
  const png = await rasterize(cardSvg(options, background), {
    fitTo: { mode: "width", value: WIDTH },
    font: { fontBuffers: [fontBuffer(direction)] },
  });

  Bun.Image.backend = "bun";
  return await new Bun.Image(png).png({ compressionLevel: 9 }).buffer();
};

declare global {
  var stllOgCardRenderer: Promise<void> | undefined;
}

/**
 * The renderer may be initialised once per process. A site build holds two
 * copies of this module, the bundled one behind the changelog endpoint and the
 * one the og-cards integration imports, so the shared promise is global.
 */
const initialize = async (): Promise<void> => {
  // Resolved from a directory only the landing app has: the working directory
  // may be the repository root, which does not depend on the renderer.
  globalThis.stllOgCardRenderer ??= Bun.file(
    Bun.resolveSync(
      "@resvg/resvg-wasm/index_bg.wasm",
      resolveLandingPath("public"),
    ),
  )
    .arrayBuffer()
    .then(initWasm);
  await globalThis.stllOgCardRenderer;
};

/** Frees the renderer's memory by hand: the garbage collector does not see it. */
const rasterize = async (
  svg: string,
  options: ResvgRenderOptions,
): Promise<Uint8Array> => {
  await initialize();
  const renderer = new Resvg(svg, options);
  try {
    const image = renderer.render();
    try {
      return image.asPng();
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
};

const fonts = new Map<CardDirection, Uint8Array>();

const fontBuffer = (direction: CardDirection): Uint8Array => {
  const cached = fonts.get(direction);
  if (cached !== undefined) {
    return cached;
  }
  const font = readFileSync(CARD_FACES[direction].path);
  fonts.set(direction, font);
  return font;
};

const cardSvg = (
  { headline, badge, direction = "ltr" }: OgCardOptions,
  backgroundImage: string,
): string => {
  const rtl = direction === "rtl";
  // The whole card mirrors, not just the text: an Arabic reader starts at the
  // right edge, so the wordmark and the headline both anchor there.
  const textX = rtl ? WIDTH - MARGIN_X : MARGIN_X;
  const anchor = rtl ? "end" : "start";
  const { fontSize, lines } = fitHeadline(headline);
  // Arabic sets taller than Latin at the same size: its ascenders, descenders
  // and marks collide at the tight leading the display face is drawn for.
  const lineHeight = Math.round(fontSize * (rtl ? 1.2 : 0.9));
  const firstBaseline = HEADLINE_BASELINE - (lines.length - 1) * lineHeight;
  // One <text> per line rather than one <text> of <tspan>s: resvg mis-places
  // tspans that carry their own x under direction="rtl", stacking the Arabic
  // lines on top of each other.
  const headlineMarkup = lines
    .map(
      (line, index) =>
        `<text x="${textX}" y="${firstBaseline + index * lineHeight}" text-anchor="${anchor}" direction="${direction}" class="display" font-size="${fontSize}">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  return String.raw`<svg width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <style>
      .display {
        font-family: "${CARD_FACES[direction].family}", sans-serif;
        letter-spacing: -0.02em;
        fill: ${HEADLINE_INK};
        font-weight: 400;
      }
    </style>
  </defs>

  <image href="data:image/png;base64,${backgroundImage}" x="0" y="0" width="${WIDTH}" height="${HEIGHT}" preserveAspectRatio="xMidYMid slice" />
  <rect width="${WIDTH}" height="${HEIGHT}" fill="${BACKGROUND_WASH}" fill-opacity="0.04" />

  <image
    href="data:image/svg+xml;base64,${wordmark(direction)}"
    x="${rtl ? WIDTH - MARGIN_X - WORDMARK_WIDTH : MARGIN_X}"
    y="72"
    width="${WORDMARK_WIDTH}"
    height="62"
    preserveAspectRatio="${rtl ? "xMaxYMin" : "xMinYMin"} meet"
  />
  ${badge === undefined ? "" : `<text x="${rtl ? MARGIN_X : WIDTH - MARGIN_X}" y="122" text-anchor="${rtl ? "start" : "end"}" class="display" font-size="58">${escapeXml(badge)}</text>`}

  ${headlineMarkup}
</svg>`;
};

const WORDMARK_WIDTH = 236;

/** How much of the card's width the glass may take, from the edge the words
 *  end at. The rays thin out towards the words. */
const GLASS_SHARE = 0.62;
/** How far the glass moves out over that edge. */
const GLASS_SHIFT = 0.1;

const backgrounds = new Map<CardDirection, Promise<string>>();

/**
 * The brand's glass opposite the edge the page's direction starts at, so the
 * wordmark and the start of every line stand on clear ground; only a long
 * line's end reaches the rays, where they are palest. Drawn at card size once
 * per direction: its blur dominates a card's render time, and every page gets
 * a card.
 */
export const cardBackground = async (
  direction: CardDirection,
): Promise<string> => {
  const cached = backgrounds.get(direction);
  if (cached !== undefined) {
    return await cached;
  }
  const drawn = drawBackground(direction);
  backgrounds.set(direction, drawn);
  return await drawn;
};

const drawBackground = async (direction: CardDirection): Promise<string> => {
  // The drawing is densest at its left edge, which is where Arabic ends.
  const side = direction === "rtl" ? "" : `translate(${WIDTH} 0) scale(-1 1) `;
  const png = await rasterize(
    `<svg width="${WIDTH}" height="${HEIGHT}" xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="side"><rect width="${WIDTH * GLASS_SHARE}" height="${HEIGHT}" /></clipPath></defs><rect width="100%" height="100%" fill="white" /><g transform="${side}" clip-path="url(#side)"><g transform="translate(${-WIDTH * GLASS_SHIFT} 0)">${flutedGlassSvg()}</g></g></svg>`,
    { fitTo: { mode: "width", value: WIDTH } },
  );
  return png.toBase64();
};

const logos = new Map<string, string>();

/** The same pair the header and footer switch between (SiteHeader, LandingFooter). */
const wordmark = (direction: "ltr" | "rtl"): string => {
  const file = direction === "rtl" ? "stella-logo-ar.svg" : "stella-logo.svg";
  const cached = logos.get(file);
  if (cached !== undefined) {
    return cached;
  }
  const encoded = readFileSync(
    resolveLandingPath("public", "images", file),
  ).toBase64();
  logos.set(file, encoded);
  return encoded;
};

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
