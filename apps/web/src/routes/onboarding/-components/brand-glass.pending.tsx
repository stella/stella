import type { ComponentProps } from "react";

import { FlutedGlass } from "@stll/ui/fluted-glass";

const GLASS_DARK_URL = "/branding/onboarding-gradient-dark.svg";
const GLASS_LIGHT_URL = "/branding/onboarding-gradient-light.svg";

/** The brand's glass with the rays this app serves. */
export const BrandGlass = (
  props: Pick<ComponentProps<typeof FlutedGlass>, "placement" | "variant">,
) => (
  <FlutedGlass {...props} darkSrc={GLASS_DARK_URL} lightSrc={GLASS_LIGHT_URL} />
);
