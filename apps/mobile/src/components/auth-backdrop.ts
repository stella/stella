import { authSkyPhaseAt } from "@stll/ui/auth-sky.logic";
import type { AuthSkyPhase, AuthSkyScheme } from "@stll/ui/auth-sky.logic";

import { AUTH_SKY_COLORS } from "@/ui-theme.gen";

/** Every phase's tint in both schemes, generated from the shared web theme. */
const SKY = AUTH_SKY_COLORS satisfies Record<
  AuthSkyPhase,
  Record<AuthSkyScheme, string>
>;

/**
 * The web sign-in's backdrop (apps/web/src/styles/app.css): the page
 * background down to 40%, then the sky of the local time of day toward the
 * foot, per colour scheme.
 */
export const authGradientEndAt = (hour: number, scheme: AuthSkyScheme) =>
  SKY[authSkyPhaseAt(hour)][scheme];

/** Where the background starts turning, as a fraction of the height. */
export const AUTH_GRADIENT_START = 0.4;
