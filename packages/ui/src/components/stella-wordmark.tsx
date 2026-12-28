import type { SVGProps } from "react";

import { STELLA_WORDMARK, wordmarkPaths } from "./stella-wordmark.shared";

const lettering = (locale: string) =>
  wordmarkPaths(locale).map(({ d, transform }) => (
    <path d={d} key={d} transform={transform} />
  ));

/** Pending frames can precede the translation provider. In those frames the
 * document already declares the language, so CSS selects it before paint. */
export const StellaWordmark = ({
  locale,
  ...props
}: SVGProps<SVGSVGElement> & { locale?: string | undefined }) => (
  <svg
    aria-hidden={
      props["aria-label"] === undefined &&
      props["aria-labelledby"] === undefined
        ? true
        : undefined
    }
    fill="currentColor"
    viewBox={STELLA_WORDMARK.viewBox}
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    {locale === undefined ? (
      <>
        <g className="[&:lang(ar)]:hidden">{lettering("en")}</g>
        <g className="hidden [&:lang(ar)]:block">{lettering("ar")}</g>
      </>
    ) : (
      lettering(locale)
    )}
  </svg>
);

export const StellaWordmarkLatin = (props: SVGProps<SVGSVGElement>) => (
  <StellaWordmark {...props} locale="en" />
);
