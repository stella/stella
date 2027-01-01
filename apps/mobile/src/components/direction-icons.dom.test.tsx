import type { ReactNode } from "react";

import { afterAll, afterEach, expect, mock, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/" });

const direction = { isRTL: false };
void mock.module("react-native", () => ({ I18nManager: direction }));

type SvgProps = {
  children?: ReactNode;
  d?: string;
  style?: { transform: { scaleX: number }[] };
};
const Svg = ({ children, style }: SvgProps) => (
  <div>
    {children} {style?.transform.at(0)?.scaleX ?? 1}
  </div>
);
const Path = ({ d }: SvgProps) => <i>{d}</i>;
const Nothing = () => null;
void mock.module("react-native-svg", () => ({
  default: Svg,
  Circle: Nothing,
  ClipPath: Nothing,
  Defs: Nothing,
  Ellipse: Nothing,
  G: Nothing,
  Line: Nothing,
  LinearGradient: Nothing,
  Path,
  Polygon: Nothing,
  Polyline: Nothing,
  RadialGradient: Nothing,
  Rect: Nothing,
  Stop: Nothing,
  Svg,
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BackIcon, DisclosureIcon, LeavesAppMark, OnwardIcon } =
  await import("@/components/direction-icons");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
  direction.isRTL = false;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const shown = async (icon: ReactNode) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(icon);
  });
  const text = container.textContent;
  await act(async () => {
    root.unmount();
  });
  return text;
};

const turnOf = (text: string) => text.split(" ").at(-1);

test.each([
  { isRTL: false, turned: "1" },
  { isRTL: true, turned: "-1" },
])(
  "marks point along the reading direction, right to left: $isRTL",
  async ({ isRTL, turned }) => {
    direction.isRTL = isRTL;
    const onward = await shown(<OnwardIcon />);
    expect(turnOf(onward)).toBe(turned);
    expect(turnOf(await shown(<BackIcon />))).toBe(turned);
    expect(turnOf(await shown(<LeavesAppMark />))).toBe(turned);
    expect(await shown(<DisclosureIcon open={false} />)).toBe(onward);
    // Down is down in every language.
    expect(turnOf(await shown(<DisclosureIcon open />))).toBe("1");
  },
);
