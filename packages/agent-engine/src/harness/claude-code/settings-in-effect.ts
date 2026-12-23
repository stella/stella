import * as v from "valibot";

import type { HarnessRunPolicy } from "../adapter";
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
 * folders; wherever stella's writes ask, the rule that asks. What it
 * only lets through (`allowWrite`, `allowRead`, the `Read` rules) is left
 * out: where it did not apply, the turn asks or fails more, never less.
 */
export type ConfiningSettings = {
  sandbox?:
    | {
        filesystem: {
          denyWrite?: readonly string[];
          denyRead?: readonly string[];
        };
        /**
         * The organization's network limit: commands reach these hosts and,
         * with `strictAllowlist`, no others, not even with the member's
         * leave; without it (an `ask` network), each other host only once
         * the member allows it, and no command runs without being asked
         * about (`autoAllowBashIfSandboxed` off).
         */
        network?: {
          allowedDomains: readonly string[];
          strictAllowlist: boolean;
        };
        autoAllowBashIfSandboxed?: boolean;
      }
    | undefined;
  permissions?:
    | {
        deny?: readonly string[] | undefined;
      }
    | undefined;
  /** The rules that ask before stella's tools, and the level they are for. */
  stellaWrites?:
    | {
        ask: readonly string[];
        approvals: HarnessRunPolicy["approvals"];
      }
    | undefined;
};

/** What the agent is told when the network limit is not in effect. */
const NETWORK_LIMIT_NOT_IN_EFFECT =
  "The harness did not put your organization's limit on what it may reach on the internet in effect, so the turn did not start. Check the managed settings of the harness on this computer.";

/**
 * Whether the sandbox the CLI reports would let commands reach more than the
 * limit `sent` lists: a host it does not list (from the managed settings, or
 * a `WebFetch(domain:…)` allow rule, which joins the same list), hosts it
 * would ask about instead of refusing, a command run outside the sandbox (on
 * request or as an excluded command), a weaker network lock, macOS automation
 * of another app, a Unix socket or system service past it, or a proxy that
 * replaces its own. Under an `ask` network (`strictAllowlist` not sent), also
 * a command run without being asked about, or a rule that allows commands
 * ahead: a command may name hosts, which only its approval shows the member.
 */
const widensNetwork = (
  sent: NonNullable<NonNullable<ConfiningSettings["sandbox"]>["network"]>,
  sandbox: NonNullable<
    v.InferOutput<typeof EffectiveSettingsSchema>["sandbox"]
  >,
  allow: readonly string[],
) =>
  (sent.strictAllowlist && sandbox.network.strictAllowlist !== true) ||
  (!sent.strictAllowlist &&
    (sandbox.autoAllowBashIfSandboxed === true ||
      allow.some((rule) => rule === "Bash" || rule.startsWith("Bash(")))) ||
  sandbox.network.allowedDomains.some(
    (host) => !sent.allowedDomains.includes(host),
  ) ||
  allow.some((rule) => rule.startsWith("WebFetch")) ||
  sandbox.allowUnsandboxedCommands !== false ||
  sandbox.excludedCommands.length > 0 ||
  sandbox.enableWeakerNetworkIsolation === true ||
  sandbox.allowAppleEvents === true ||
  sandbox.network.allowAllUnixSockets === true ||
  sandbox.network.allowUnixSockets.length > 0 ||
  sandbox.network.allowMachLookup.length > 0 ||
  sandbox.network.httpProxyPort !== undefined ||
  sandbox.network.socksProxyPort !== undefined;

/** Whether `sent` holds anything the CLI must confirm before the turn runs. */
export const confines = (sent: ConfiningSettings): boolean =>
  sent.sandbox !== undefined ||
  sent.permissions?.deny !== undefined ||
  sent.stellaWrites !== undefined;

const missing = (
  sent: readonly string[] | undefined,
  held: readonly string[],
) => (sent ?? []).some((entry) => !held.includes(entry));

/**
 * Whether the allow rule `rule` may let a tool of the MCP server that
 * `serverRule` (`mcp__<server>`) names run unasked: a rule for the server, for
 * one of its tools, or a wildcard whose fixed start could lead to either.
 */
const mayAllowServer = (rule: string, serverRule: string) => {
  const [name = ""] = rule.split("(", 1);
  const tools = `${serverRule}__`;
  const wild = name.indexOf("*");
  if (wild === -1) {
    return name === serverRule || name.startsWith(tools);
  }
  const start = name.slice(0, wild);
  return start.startsWith(tools) || tools.startsWith(start);
};

/**
 * Whether stella's writes could run unasked. Auto's own check may let one
 * through, so there the rules must hold. Below it the permission mode asks by
 * itself, and only an allow rule in effect could pass it.
 */
const mayRunUnasked = (
  { ask, approvals }: NonNullable<ConfiningSettings["stellaWrites"]>,
  {
    permissions,
    allowManagedPermissionRulesOnly,
  }: v.InferOutput<typeof EffectiveSettingsSchema>,
) =>
  (allowManagedPermissionRulesOnly === true || missing(ask, permissions.ask)) &&
  (approvals === "auto" ||
    ask.some((serverRule) =>
      permissions.allow.some((rule) => mayAllowServer(rule, serverRule)),
    ));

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
    sent.sandbox === undefined || sent.sandbox.network !== undefined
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
  const networkLimited = sent.sandbox?.network !== undefined;
  if (sent.sandbox !== undefined) {
    const name = CLAUDE_PLATFORM_NAMES[platform];
    if (
      sandbox?.enabled !== true ||
      sandbox.failIfUnavailable !== true ||
      name === undefined ||
      (sandbox.enabledPlatforms !== undefined &&
        !sandbox.enabledPlatforms.includes(name))
    ) {
      return networkLimited
        ? NETWORK_LIMIT_NOT_IN_EFFECT
        : "The harness did not turn on the sandbox full auto runs in. Choose another permission level, or check the managed settings of the harness on this computer.";
    }
    if (
      sandbox.filesystem.disabled === true ||
      missing(
        sent.sandbox.filesystem.denyWrite,
        sandbox.filesystem.denyWrite,
      ) ||
      missing(sent.sandbox.filesystem.denyRead, sandbox.filesystem.denyRead)
    ) {
      return `The harness did not apply all of the sandbox's file rules, ${stopped}`;
    }
    if (
      sent.sandbox.network !== undefined &&
      widensNetwork(sent.sandbox.network, sandbox, permissions.allow)
    ) {
      return NETWORK_LIMIT_NOT_IN_EFFECT;
    }
  }
  if (
    sent.permissions?.deny !== undefined &&
    (allowManagedPermissionRulesOnly === true ||
      missing(sent.permissions.deny, permissions.deny))
  ) {
    if (networkLimited) {
      return NETWORK_LIMIT_NOT_IN_EFFECT;
    }
    return sent.sandbox === undefined
      ? "The harness did not apply the rules that keep it from editing your skills, so the turn did not start. Check the managed settings of the harness on this computer."
      : "The harness did not apply the rules that keep it from editing your skills, so full auto did not start. Choose another permission level, or check the managed settings of the harness on this computer.";
  }
  if (
    sent.stellaWrites !== undefined &&
    mayRunUnasked(sent.stellaWrites, effective.output)
  ) {
    return `The harness did not apply the rule that asks you before it changes data in stella, so ${sent.stellaWrites.approvals} did not start. Choose another permission level, or check the managed settings of the harness on this computer.`;
  }
  return null;
};
