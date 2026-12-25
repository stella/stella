import type { CSSProperties, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, mock, test } from "bun:test";
import { graphemeSegments } from "unicode-segmenter/grapheme";

import { matterTileLetter } from "./matter-icon.shared";

const NativeView = ({
  accessibilityElementsHidden,
  children,
  importantForAccessibility,
  style,
}: {
  accessibilityElementsHidden?: boolean;
  children?: ReactNode;
  importantForAccessibility?: string;
  style?: CSSProperties;
}) => (
  <div
    data-hide-descendants={importantForAccessibility}
    data-hidden={accessibilityElementsHidden}
    style={style}
  >
    {children}
  </div>
);

const NativeText = ({
  children,
  style,
}: {
  children?: ReactNode;
  style?: CSSProperties;
}) => <span style={style}>{children}</span>;

await mock.module("lucide-react-native", () => ({
  LayersIcon: () => <svg data-icon="layers" />,
}));
await mock.module("react-native", () => ({
  Text: NativeText,
  View: NativeView,
  useColorScheme: () => "dark",
}));
await mock.module("react-native-svg", () => ({
  default: ({ children }: { children: ReactNode }) => <svg>{children}</svg>,
  Path: () => <path />,
}));
const variableColour = (variable: string) => {
  switch (variable) {
    case "--color-matter-tile-light":
      return "#ffffff";
    case "--color-matter-tile-dark":
      return "#0a0a0a";
    case "--color-option-blue-soft":
      return "#a9d8fb";
    default:
      return "#0000ff";
  }
};

await mock.module("uniwind", () => ({
  useCSSVariable: (value: string[]) => value.map(variableColour),
}));

const { MatterIcon } = await import("./matter-icon.native");

describe("native matter tiles", () => {
  test("hide the tile from accessibility and capitalize in the active locale", () => {
    const markup = renderToStaticMarkup(
      <MatterIcon
        locale="tr"
        matter={{ id: "lease", color: "--option-blue", name: "  «iş" }}
        size={18}
      />,
    );

    expect(markup).toContain(">İ</span>");
    expect(markup).toContain('data-hidden="true"');
    expect(markup).toContain('data-hide-descendants="no-hide-descendants"');
    expect(markup).toContain("width:18px");
    expect(markup).toContain("background-color:#a9d8fb");
    expect(markup).toContain("color:#ffffff");
  });

  test("keeps a coloured tile with a layers icon for punctuation-only names", () => {
    const markup = renderToStaticMarkup(
      <MatterIcon matter={{ id: "lease", color: "#000000", name: "— « »" }} />,
    );

    expect(markup).toContain('data-icon="layers"');
    expect(markup).toContain("background-color:#070707");
  });

  test("preserves combining marks and conjuncts when Hermes supplies no Intl.Segmenter", () => {
    expect(matterTileLetter(graphemeSegments("🧑🏽‍⚖️ — C\u030cást"))).toBe(
      "C\u030c",
    );
    expect(matterTileLetter(graphemeSegments(" … क्षति"))).toBe("क्ष");
  });
});
