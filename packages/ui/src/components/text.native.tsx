import type { TextProps } from "react-native";
import { Text as NativeText } from "react-native";

import { withNativeTextForeground } from "./text-native-classes";
import {
  SANS_FACES,
  TEXT_VARIANT_CLASS_NAMES,
  TEXT_VARIANT_FACES,
  type TextContract,
  type TextFace,
} from "./text.shared";

/** The embedded face of one weight, for a glyph set outside every role. */
export const sansFontFamily = (weight: TextFace["weight"]): string =>
  SANS_FACES[weight];

/** The font a role is set in, for a native control that draws its own text. */
export const textFontFamily = (variant: TextContract["variant"]): string =>
  sansFontFamily(TEXT_VARIANT_FACES[variant ?? "body"].weight);

/**
 * Text in one of the design system's roles (./text.shared.ts), as the web
 * renderer (./text.tsx) sets it: the same size and colour, in the role's
 * embedded face.
 */
export const Text = ({
  className,
  style,
  variant = "body",
  ...props
}: Omit<TextProps, keyof TextContract> &
  TextContract & { className?: string | undefined }) => (
  <NativeText
    className={withNativeTextForeground(
      `${TEXT_VARIANT_CLASS_NAMES[variant]} ${className ?? ""}`,
    )}
    style={[{ fontFamily: textFontFamily(variant) }, style]}
    {...props}
  />
);

export type { TextVariant } from "./text.shared";
