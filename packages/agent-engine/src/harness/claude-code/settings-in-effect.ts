import * as v from "valibot";

import {
  CLAUDE_PLATFORM_NAMES,
  EffectiveSettingsSchema,
  GetSettingsResponseSchema,
} from "./protocol";

/**
 * What of a turn's `--settings` keeps it confined: in full auto, the
 * sandbox (on, and refusing to start rather than run without it) and the
 * paths its commands may not write or read; with skills, at every
 * permission level, the rules that keep the file tools out of the skill
 * folders. What it only lets through (`allowWrite`, `allowRead`, the `Read`
 * rules) is left out: where it did not apply, the turn asks or fails more,
 * never less.
 */
export type ConfiningSettings = {
  sandbox?:
    | {
        filesystem: {
          denyWrite?: readonly string[];
          denyRead?: readonly string[];
        };
      }
    | undefined;
  permissions?: { deny: readonly string[] } | undefined;
};

/** Whether `sent` holds anything the CLI must confirm before the turn runs. */
export const confines = (sent: ConfiningSettings): boolean =>
  sent.sandbox !== undefined || sent.permissions !== undefined;

const missing = (
  sent: readonly string[] | undefined,
  held: readonly string[],
) => (sent ?? []).some((entry) => !held.includes(entry));

/**
 * Why the settings the CLI reports in effect (its `get_settings` answer, or
 * `undefined` when it gave none) would let a turn run less confined than
 * `sent` says, or `null` when everything in `sent` holds. An answer of
 * another shape, or one cut short, holds nothing. The organization's
 * managed settings may add to what is sent, or make the sandbox stricter,
 * and the turn still runs.
 */
export const settingsNotInEffect = (
  sent: ConfiningSettings,
  answer: unknown,
  platform: NodeJS.Platform,
): string | null => {
  const stopped =
    sent.sandbox === undefined
      ? "so the turn did not start. Check the managed settings of the harness on this computer."
      : "so full auto did not start. Choose another permission level.";
  const response = v.safeParse(GetSettingsResponseSchema, answer);
  if (!response.success || response.output.withheld === true) {
    return `The harness did not say which settings are in effect, ${stopped}`;
  }
  const effective = v.safeParse(
    EffectiveSettingsSchema,
    response.output.effective,
  );
  if (!effective.success) {
    return `The harness reported its settings in a shape stella does not read, ${stopped}`;
  }
  const { sandbox, permissions, allowManagedPermissionRulesOnly } =
    effective.output;
  if (sent.sandbox !== undefined) {
    const name = CLAUDE_PLATFORM_NAMES[platform];
    if (
      sandbox?.enabled !== true ||
      sandbox.failIfUnavailable !== true ||
      name === undefined ||
      (sandbox.enabledPlatforms !== undefined &&
        !sandbox.enabledPlatforms.includes(name))
    ) {
      return "The harness did not turn on the sandbox full auto runs in. Choose another permission level, or check the managed settings of the harness on this computer.";
    }
    if (
      missing(
        sent.sandbox.filesystem.denyWrite,
        sandbox.filesystem.denyWrite,
      ) ||
      missing(sent.sandbox.filesystem.denyRead, sandbox.filesystem.denyRead)
    ) {
      return `The harness did not apply all of the sandbox's file rules, ${stopped}`;
    }
  }
  if (
    sent.permissions !== undefined &&
    (allowManagedPermissionRulesOnly === true ||
      missing(sent.permissions.deny, permissions.deny))
  ) {
    return sent.sandbox === undefined
      ? "The harness did not apply the rules that keep it from editing your skills, so the turn did not start. Check the managed settings of the harness on this computer."
      : "The harness did not apply the rules that keep it from editing your skills, so full auto did not start. Choose another permission level, or check the managed settings of the harness on this computer.";
  }
  return null;
};
