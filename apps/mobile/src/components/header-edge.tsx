import type { PropsWithChildren } from "react";

import { StyleSheet, View } from "react-native";
import type { ColorValue } from "react-native";

/** How far under the bar the content is still fading out. */
const EDGE_HEIGHT = 16;

type HeaderEdgeProps = PropsWithChildren<{
  /** The solid bar's hex colour; a see-through bar has no edge to soften. */
  color: ColorValue | undefined;
}>;

/**
 * The colour with nothing left of it. Not "transparent", which is black and
 * would grey a light screen on the way there.
 */
const fadedOut = (hex: string) => `${hex}${hex.length === 4 ? "0" : "00"}`;

/**
 * A screen under a solid bar. What scrolls away fades into the bar's colour
 * instead of being cut off along a line nobody can see.
 */
export const HeaderEdge = ({ children, color }: HeaderEdgeProps) => (
  <>
    {children}
    {typeof color !== "string" ? null : (
      <View
        pointerEvents="none"
        style={[
          styles.edge,
          {
            backgroundImage: [
              {
                type: "linear-gradient",
                direction: "to bottom",
                colorStops: [{ color }, { color: fadedOut(color) }],
              },
            ],
          },
        ]}
      />
    )}
  </>
);

const styles = StyleSheet.create({
  edge: {
    height: EDGE_HEIGHT,
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
});
