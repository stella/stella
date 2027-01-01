// Passive regression fixture for
// `mobile-sized-text-fixed/mobile-sized-text-fixed`: initials stay inside their
// circle at every text size.

import type { ReactNode } from "react";

type Part = (props: {
  allowFontScaling?: boolean;
  children?: ReactNode;
  style: { fontSize: number };
}) => ReactNode;

export const Initials = ({ Text, size }: { Text: Part; size: number }) => [
  // oxlint-disable-next-line mobile-sized-text-fixed/mobile-sized-text-fixed -- grows out of its circle
  <Text key="grows" style={{ fontSize: size * 0.42 }}>
    PH
  </Text>,
  // expect-clean: mobile-sized-text-fixed/mobile-sized-text-fixed
  <Text allowFontScaling={false} key="fixed" style={{ fontSize: size * 0.42 }}>
    PH
  </Text>,
];
