import { panic } from "better-result";

import type { EffectiveGrants } from "./auth/command-scopes.js";
import { scopePreflightFailure } from "./auth/command-scopes.js";
import {
  capabilityCatalogMissingMessage,
  capabilityCatalogUnreadReason,
} from "./capability-catalog-session.js";
import type { CallerFeatureAccess } from "./feature-command-projection.js";
import { invokesCapabilityCommand } from "./live-capability-catalog.js";
import { EXIT_CODES } from "./mcp-constants.js";
import type {
  CapabilityCatalogState,
  CurrentRegistry,
} from "./registry-refresh.js";
import type { RouteNode } from "./route-types.js";

export type CommandUnavailableCause =
  | { type: "missing-scope"; scope: string; loginCommand: string }
  | { type: "feature-disabled"; command: string; feature?: string }
  | { type: "protocol-incompatible"; message: string }
  | { type: "unknown-to-server"; command: string }
  | {
      type: "capability-catalog-unavailable";
      reason: string;
      signedIn: boolean;
    };

/** Reasons remain distinct: a missing grant never implies a disabled feature. */
export const commandUnavailableMessage = (
  cause: CommandUnavailableCause,
): string => {
  switch (cause.type) {
    case "missing-scope":
      if (cause.scope === "stella:organization_create") {
        return `To create an organization, run '${cause.loginCommand}' and choose a sign-in method outside your organization.`;
      }
      return `Missing scope ${cause.scope}. Re-run '${cause.loginCommand}' to grant the complete scope set.`;
    case "feature-disabled":
      return `Command '${cause.command}' is not enabled for this organization${cause.feature === undefined ? "" : ` (feature: ${cause.feature})`}.`;
    case "protocol-incompatible":
      return `Server protocol is incompatible. ${cause.message}`;
    case "unknown-to-server":
      return `Command '${cause.command}' is unknown to this server.`;
    case "capability-catalog-unavailable":
      return capabilityCatalogMissingMessage(cause.reason);
    default:
      cause satisfies never;
      return panic("Unexpected command unavailability cause");
  }
};

export const commandUnavailableExitCode = (
  cause: CommandUnavailableCause,
): number => {
  switch (cause.type) {
    case "missing-scope":
      return EXIT_CODES.auth;
    case "feature-disabled":
      return EXIT_CODES.featureDisabled;
    case "capability-catalog-unavailable":
      return cause.signedIn ? EXIT_CODES.server : EXIT_CODES.auth;
    case "protocol-incompatible":
    case "unknown-to-server":
      return EXIT_CODES.server;
    default:
      cause satisfies never;
      return panic("Unexpected command unavailability cause");
  }
};

/**
 * A `capability <domain> <action>` invocation without a catalog to build it
 * from needs the server, whatever the command. With a catalog, an unknown or
 * hidden capability command is attributed like any other command.
 */
export const capabilityCommandUnavailableCause = ({
  argv,
  tree,
  catalog,
  signedIn,
}: {
  argv: readonly string[];
  tree: RouteNode;
  catalog: CapabilityCatalogState | undefined;
  signedIn: boolean;
}): CommandUnavailableCause | undefined => {
  if (
    catalog?.status === "loaded" ||
    !invokesCapabilityCommand({ argv, tree })
  ) {
    return undefined;
  }
  return {
    type: "capability-catalog-unavailable",
    reason:
      catalog?.status === "unavailable"
        ? catalog.reason
        : capabilityCatalogUnreadReason({
            localBatchValidation: false,
            signedIn,
          }),
    signedIn,
  };
};

type ResolveCommandUnavailableCauseOptions = {
  argv: readonly string[];
  baked: RouteNode;
  current: RouteNode;
  effectiveGrants: EffectiveGrants;
  featureAccess?: CallerFeatureAccess | undefined;
  serverUrl?: string | undefined;
  evidence?:
    | Pick<
        CurrentRegistry,
        "featureOmittedTools" | "featureOmittedCapabilities"
      >
    | undefined;
};

/** Prefer explicit server omission evidence; scope grants work for opaque tokens too. */
export const resolveCommandUnavailableCause = ({
  argv,
  baked,
  current,
  effectiveGrants,
  serverUrl,
  evidence,
  featureAccess,
}: ResolveCommandUnavailableCauseOptions):
  CommandUnavailableCause | undefined => {
  const delimiterIndex = argv.indexOf("--");
  const options = delimiterIndex === -1 ? argv : argv.slice(0, delimiterIndex);
  const intent = ["--help", "-h", "--schema"].some((flag) =>
    options.includes(flag),
  )
    ? "describe"
    : "execute";
  let known: RouteNode = baked;
  let visible: RouteNode | undefined = current;
  let skipServerValue = false;
  for (const arg of argv) {
    if (skipServerValue) {
      skipServerValue = false;
      continue;
    }
    if (arg === "--server") {
      skipServerValue = true;
      continue;
    }
    if (arg.startsWith("--server=")) {
      continue;
    }
    if (arg.startsWith("-") || known.kind !== "route") {
      return undefined;
    }
    const child = Object.hasOwn(known.children, arg)
      ? known.children[arg]
      : undefined;
    if (child === undefined) {
      return undefined;
    }
    known = child;
    visible =
      visible?.kind === "route" && Object.hasOwn(visible.children, arg)
        ? visible.children[arg]
        : undefined;
    switch (known.kind) {
      case "route":
        continue;
      case "leaf":
      case "capability-leaf": {
        return boundCommandUnavailableCause({
          known,
          current: visible,
          intent,
          effectiveGrants,
          serverUrl,
          evidence,
          featureAccess,
        });
      }
      default:
        known satisfies never;
        return panic("Unexpected command node");
    }
  }
  return undefined;
};

type BoundCommandUnavailableCauseOptions = Pick<
  ResolveCommandUnavailableCauseOptions,
  "effectiveGrants" | "serverUrl" | "evidence" | "featureAccess"
> & {
  known: Exclude<RouteNode, { kind: "route" }>;
  current: RouteNode | undefined;
  intent: "describe" | "execute";
};

/** Attribute a resolved binding only to attested feature denials or known missing grants. */
const boundCommandUnavailableCause = ({
  known,
  current,
  intent,
  effectiveGrants,
  serverUrl,
  evidence,
  featureAccess,
}: BoundCommandUnavailableCauseOptions):
  CommandUnavailableCause | undefined => {
  const omittedForFeature =
    known.kind === "leaf"
      ? evidence?.featureOmittedTools?.includes(known.spec.toolName) === true ||
        featureAccess?.disabled?.tools.includes(known.spec.toolName) === true
      : evidence?.featureOmittedCapabilities?.includes(
          known.spec.capabilityId,
        ) === true ||
        featureAccess?.disabled?.capabilities.includes(
          known.spec.capabilityId,
        ) === true;
  const command = known.spec.commandPath.join(" ");
  if (omittedForFeature) {
    const feature = known.spec.featureId ?? known.spec.feature;
    return {
      type: "feature-disabled",
      command,
      ...(feature === undefined ? {} : { feature }),
    };
  }
  if (current !== undefined && intent === "describe") {
    return undefined;
  }
  const scopeFailure = scopePreflightFailure({
    scope: known.spec.scope,
    additionalScopes: known.spec.additionalScopes,
    effectiveGrants,
    serverUrl,
  });
  if (scopeFailure !== undefined) {
    return scopeFailure;
  }
  // A hidden feature-marked command alone is not proof of disabled enrolment.
  return current === undefined && evidence !== undefined
    ? { type: "unknown-to-server", command }
    : undefined;
};
