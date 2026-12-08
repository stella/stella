/**
 * The sign-in sky: the colour the sign-in backdrop fades into
 * (`--auth-gradient-end`) follows the visitor's local time of day, while the
 * light or dark theme still decides which shade of it shows.
 *
 * This is the one owner of the phases and the hours they start at. Their
 * colours are theme tokens: theme.css declares one per phase and scheme under
 * `[data-sky]`, and the mobile theme generator carries them to native. The
 * web's pre-paint script (apps/web/public/prepaint-init.js) and those rules
 * are pinned to this list by scripts/auth-sky.test.ts.
 */

/** The phases in the order a day passes through them, from early morning. */
export const AUTH_SKY_PHASES = ["dawn", "day", "golden", "dusk"] as const;

export type AuthSkyPhase = (typeof AUTH_SKY_PHASES)[number];

export type AuthSkyScheme = "light" | "dark";

/**
 * The local hour (0-23) each phase starts at. A phase lasts until the next
 * one starts; dusk runs on through the night until dawn.
 */
export const AUTH_SKY_PHASE_START_HOURS = {
  dawn: 5,
  day: 9,
  golden: 17,
  dusk: 20,
} as const satisfies Record<AuthSkyPhase, number>;

/**
 * The phase the theme's bare tint shows: without a local clock (server
 * render, scripts off) and with `data-sky` naming it.
 */
export const AUTH_SKY_DEFAULT_PHASE = "day" satisfies AuthSkyPhase;

/** The phase that runs on past midnight until the first one starts. */
const OVERNIGHT_PHASE = "dusk" satisfies AuthSkyPhase;

/**
 * The phase for a local hour (0-23): the last phase whose start hour has
 * passed, or the overnight phase before the first one starts.
 */
export const authSkyPhaseAt = (hour: number): AuthSkyPhase =>
  AUTH_SKY_PHASES.findLast(
    (phase) => AUTH_SKY_PHASE_START_HOURS[phase] <= hour,
  ) ?? OVERNIGHT_PHASE;
