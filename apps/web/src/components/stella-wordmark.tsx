import type { SVGProps } from "react";

import { StellaWordmark as LocalizedWordmark } from "@stll/ui/stella-wordmark";

import { useMessageLocale } from "@/i18n/message-locale";

export const StellaWordmark = (props: SVGProps<SVGSVGElement>) => (
  <LocalizedWordmark {...props} locale={useMessageLocale()} />
);
