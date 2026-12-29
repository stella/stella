import Svg, { Path } from "react-native-svg";
import { useCSSVariable } from "uniwind";

import { STELLA_WORDMARK, wordmarkPaths } from "./stella-wordmark.shared";

const BOX = STELLA_WORDMARK.viewBox.split(" ").map(Number);
const WIDTH = BOX[2] ?? 1;
const HEIGHT = BOX[3] ?? 1;

type WordmarkProps = { height?: number | undefined };

export const StellaWordmark = ({
  height = 20,
  locale,
}: WordmarkProps & { locale: string }) => {
  const foreground = useCSSVariable("--color-foreground");
  return (
    <Svg
      accessibilityLabel="stella"
      height={height}
      viewBox={STELLA_WORDMARK.viewBox}
      width={(height * WIDTH) / HEIGHT}
    >
      {wordmarkPaths(locale).map(({ d, transform }) => (
        <Path
          d={d}
          transform={transform}
          fill={typeof foreground === "string" ? foreground : "currentColor"}
          key={d}
        />
      ))}
    </Svg>
  );
};

export const StellaWordmarkLatin = (props: WordmarkProps) => (
  <StellaWordmark {...props} locale="en" />
);
