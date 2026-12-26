import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import {
  MatterIcon,
  MatterIconLocaleProvider,
  MattersNavIcon,
} from "./matter-icon";
import {
  MATTER_TILE_DARK_GROUND_PERCENT,
  MATTER_TILE_LIGHT_GROUND_PERCENT,
  matterTileLetter,
  mixMatterTileBackground,
} from "./matter-icon.shared";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

describe("MatterIcon", () => {
  test.each([
    { name: '  "Česká smlouva', initial: "Č" },
    { name: " — «C\u030cást", initial: "C\u030c" },
    { name: "🧑🏽‍⚖️ — ٣ عقود", initial: "٣" },
    { name: "؟عقد", initial: "ع" },
    { name: " — ⚖️ ", initial: null },
  ])(
    "selects the first letter or digit grapheme from $name",
    ({ name, initial }) => {
      expect(matterTileLetter(graphemes.segment(name))).toBe(initial);
    },
  );

  test("draws a decorative tile with caller sizing and locale casing", () => {
    const markup = renderToStaticMarkup(
      <MatterIconLocaleProvider locale="tr">
        <MatterIcon
          className="size-3"
          matter={{ id: "contract", color: "--option-amber", name: "   «iş" }}
        />
      </MatterIconLocaleProvider>,
    );

    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('data-slot="matter-tile"');
    expect(markup).toContain("size-3");
    expect(markup).not.toContain("size-4");
    expect(markup).toContain('lang="tr"');
    expect(markup).toContain(">İ</text>");
    expect(markup).not.toContain("lucide-layers");
  });

  test("keeps the matter colour behind the layers glyph without a letter or digit", () => {
    const markup = renderToStaticMarkup(
      <MatterIcon matter={{ id: "contract", color: "#123456", name: "⚖️" }} />,
    );

    expect(markup).toContain('data-slot="matter-tile"');
    expect(markup).toContain("color-mix(in srgb, #123456");
    expect(markup).toContain("lucide-layers");
    expect(markup).not.toContain("<text");
  });

  test("leaves aggregate and no-matter glyphs as layers", () => {
    const all = renderToStaticMarkup(<MatterIcon variant="all" />);
    const none = renderToStaticMarkup(<MatterIcon variant="none" />);
    const navigation = renderToStaticMarkup(<MattersNavIcon />);

    expect(navigation).toContain("lucide-layers");
    expect(all).toContain('stroke="var(--option-blue)"');
    expect(none).toContain("lucide-layers");
    expect(all).not.toContain("matter-tile");
    expect(none).not.toContain("matter-tile");
  });

  test("native tiles use the same sRGB background mix", () => {
    expect(
      mixMatterTileBackground({
        swatch: "#000000",
        ground: "#ffffff",
        groundPercent: MATTER_TILE_LIGHT_GROUND_PERCENT,
      }),
    ).toBe("#8c8c8c");
    expect(
      mixMatterTileBackground({
        swatch: "#ffffff",
        ground: "#0a0a0a",
        groundPercent: MATTER_TILE_DARK_GROUND_PERCENT,
      }),
    ).toBe("#606060");
  });
});
