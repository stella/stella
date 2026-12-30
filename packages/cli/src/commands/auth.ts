import { buildCommand, buildRouteMap } from "@stricli/core";
// `stella auth login|logout|whoami|switch` (spec 051 Phase 2).
import type { RouteMap } from "@stricli/core";
import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import {
  CLI_DEFAULT_RESOURCE_SCOPES,
  CLI_IDENTITY_SCOPES,
  CLI_REQUIRED_SCOPES,
} from "../auth/constants.js";
import { login } from "../auth/login.js";
import { logout, switchOrg, whoami } from "../auth/manage.js";
import { parseScopesFlag } from "../auth/scopes.js";
import { resolveServerUrl } from "../auth/server-resolution.js";
import { CliCommandError } from "../cli-exit-code.js";
import type { Context } from "../context.js";
import { STELLA_API_KEY } from "../env.js";
import { fetchMachineIdentity } from "../mcp-client.js";
import { EXIT_CODES } from "../mcp-constants.js";

const parseString = (input: string): string => input;

const stringFlag = (brief: string) =>
  ({ brief, kind: "parsed", optional: true, parse: parseString }) as const;

const requiredStringFlag = (brief: string) =>
  ({ brief, kind: "parsed", parse: parseString }) as const;

const formatDate = (epochMs: number): string =>
  Temporal.Instant.fromEpochMilliseconds(epochMs).toString({
    fractionalSecondDigits: 3,
  });

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * How far away an expiry is, for a reader who does not want to subtract UTC
 * timestamps in their head: "in 12 min", "in 3 h", "in 2 d", or "expired".
 */
export const describeExpiry = (expiresAt: number, now: number): string => {
  const remaining = expiresAt - now;
  if (remaining <= 0) {
    return "expired";
  }
  if (remaining < HOUR_MS) {
    return `in ${Math.max(1, Math.round(remaining / MINUTE_MS))} min`;
  }
  if (remaining < DAY_MS) {
    return `in ${Math.round(remaining / HOUR_MS)} h`;
  }
  return `in ${Math.round(remaining / DAY_MS)} d`;
};

type LoginFlags = {
  readonly org: string | undefined;
  readonly scopes: string | undefined;
  readonly server: string | undefined;
};

type ServerOrgFlags = {
  readonly org: string | undefined;
  readonly server: string | undefined;
};

type SwitchFlags = {
  readonly org: string;
  readonly server: string | undefined;
};

const loginCommand = buildCommand<LoginFlags, [], Context>({
  docs: {
    brief: "Sign in to a stella server via the browser (PKCE loopback flow)",
    fullDescription:
      "Opens the stella sign-in page in your default browser and waits for the redirect on an ephemeral localhost port. If the browser can't reach this machine (SSH/remote/headless), paste the redirected URL or the bare authorization code back into the prompt instead.",
  },
  func: async function func(this: Context, flags) {
    let resourceScopes: readonly string[] = CLI_DEFAULT_RESOURCE_SCOPES;
    let requiredScopes: readonly string[] = CLI_REQUIRED_SCOPES;
    // `--scopes` replaces the resource set only (the identity set is
    // `login`'s), and everything it names must be available.
    if (flags.scopes) {
      const parsedScopes = parseScopesFlag(flags.scopes);
      if (Result.isError(parsedScopes)) {
        return new CliCommandError(
          parsedScopes.error.message,
          EXIT_CODES.validation,
        );
      }
      resourceScopes = parsedScopes.value;
      requiredScopes = parsedScopes.value;
    }

    const result = await login(this.process, {
      configDir: this.configDir,
      orgHint: flags.org,
      requiredScopes,
      resourceScopes,
      serverFlag: flags.server,
    });

    if (Result.isError(result)) {
      return new CliCommandError(result.error.message, EXIT_CODES.auth);
    }

    const lines = [
      `Signed in to ${result.value.serverUrl} (org ${result.value.orgId}).`,
      ...(result.value.organizationNotice
        ? [result.value.organizationNotice]
        : []),
      `Granted scopes: ${result.value.grantedScopes}`,
      `Access token expires: ${formatDate(result.value.expiresAt)}`,
    ];
    this.process.stdout.write(`${lines.join("\n")}\n`);
    // `offline_access` is requested on every login, so the only way to get
    // here is a server that did not issue a refresh token for it.
    if (!result.value.hasRefreshToken) {
      this.process.stderr.write(
        "The server issued no refresh token; re-run `stella auth login` once this token expires.\n",
      );
    }
    return undefined;
  },
  parameters: {
    flags: {
      org: stringFlag(
        "Organization slug to preselect on the sign-in page; a label for the browser step, the granted organization comes from the token",
      ),
      scopes: stringFlag(
        `Comma-separated stella: resource scopes to request instead of the default working set (${CLI_DEFAULT_RESOURCE_SCOPES.join(",")}); the identity scopes ${CLI_IDENTITY_SCOPES.join(",")} are always requested`,
      ),
      server: stringFlag("Stella API origin to sign in to"),
    },
  },
});

/**
 * `stella auth whoami`, factored out of the command so the machine-key path is
 * unit-testable with an injected `apiKey` (env reads stay in the thin command
 * wrapper). Returns an `Error` for stricli to surface, or `undefined` on
 * success.
 */
export const runWhoami = async ({
  process: proc,
  configDir,
  orgFlag,
  serverFlag,
  apiKey,
}: {
  process: Context["process"];
  configDir: string;
  orgFlag: string | undefined;
  serverFlag: string | undefined;
  apiKey: string | undefined;
}): Promise<Error | undefined> => {
  const serverUrlResult = await resolveServerUrl({
    configDir,
    flagValue: serverFlag,
  });
  if (Result.isError(serverUrlResult)) {
    return new CliCommandError(serverUrlResult.error.message, EXIT_CODES.auth);
  }
  const serverUrl = serverUrlResult.value;

  // `STELLA_API_KEY` takes precedence over `credentials.json` for every other
  // command, so reporting the stored credential here would describe an identity
  // nothing is actually running as. The key is opaque to the CLI (a random
  // secret, not a JWT), so we make a real authenticated round-trip and report
  // the org + scopes the SERVER resolves it to — which also proves the key is
  // valid, instead of echoing static text that prints identically for a dead key.
  if (apiKey !== undefined && apiKey !== "") {
    const identity = await fetchMachineIdentity({ serverUrl, token: apiKey });
    if (Result.isError(identity)) {
      return new CliCommandError(
        `Machine API key (STELLA_API_KEY) was rejected by ${serverUrl}: ${identity.error.message}. Confirm STELLA_API_KEY is a current, enabled key for this server.`,
        EXIT_CODES.auth,
      );
    }
    const { organizationId, scopes } = identity.value;
    proc.stdout.write(
      [
        `Server: ${serverUrl}`,
        "Credential: machine API key (STELLA_API_KEY)",
        `Organization: ${organizationId.length > 0 ? organizationId : "(unknown; server did not report one)"}`,
        `Scopes: ${scopes.length > 0 ? scopes.join(" ") : "(none reported)"}`,
        "Stored credentials are ignored while this variable is set.",
        "",
      ].join("\n"),
    );
    return undefined;
  }

  const result = await whoami(configDir, serverUrl, orgFlag);
  if (Result.isError(result)) {
    return new CliCommandError(result.error.message, EXIT_CODES.auth);
  }

  const info = result.value;
  // Account identity comes from the login `id_token`; the org stays an id
  // because no cheap endpoint resolves it to a name (see `auth/jwt.ts`).
  const account =
    info.email && info.name
      ? `${info.email} (${info.name})`
      : (info.email ?? info.name);
  const lines = [
    `Server: ${info.serverUrl}`,
    ...(account ? [`Account: ${account}`] : []),
    `Organization: ${info.orgLabel ? `${info.orgLabel} (${info.orgId})` : info.orgId}`,
    `Scopes: ${info.scope}`,
    `Expires: ${formatDate(info.expiresAt)} (${describeExpiry(info.expiresAt, Temporal.Now.instant().epochMilliseconds)})`,
    `Refresh token: ${info.hasRefreshToken ? "yes" : "no"}`,
  ];
  if (info.claims?.sub) {
    lines.push(`Subject: ${info.claims.sub}`);
  }
  proc.stdout.write(`${lines.join("\n")}\n`);
  return undefined;
};

const whoamiCommand = buildCommand<ServerOrgFlags, [], Context>({
  docs: { brief: "Show the signed-in organization, scopes, and token expiry" },
  func: async function func(this: Context, flags) {
    return await runWhoami({
      process: this.process,
      configDir: this.configDir,
      orgFlag: flags.org,
      serverFlag: flags.server,
      apiKey: STELLA_API_KEY,
    });
  },
  parameters: {
    flags: {
      org: stringFlag(
        "Organization to inspect (default: this server's default org)",
      ),
      server: stringFlag(
        "Stella API origin to inspect (default: resolved server)",
      ),
    },
  },
});

const logoutCommand = buildCommand<ServerOrgFlags, [], Context>({
  docs: { brief: "Remove a stored stella credential" },
  func: async function func(this: Context, flags) {
    const serverUrlResult = await resolveServerUrl({
      configDir: this.configDir,
      flagValue: flags.server,
    });
    if (Result.isError(serverUrlResult)) {
      return new CliCommandError(
        serverUrlResult.error.message,
        EXIT_CODES.auth,
      );
    }

    const result = await logout(
      this.configDir,
      serverUrlResult.value,
      flags.org,
    );
    if (Result.isError(result)) {
      return new CliCommandError(result.error.message, EXIT_CODES.auth);
    }

    this.process.stdout.write(
      `Signed out of ${serverUrlResult.value} (org ${result.value.orgId}).\n`,
    );
    return undefined;
  },
  parameters: {
    flags: {
      org: stringFlag(
        "Organization to sign out of (default: the only signed-in org)",
      ),
      server: stringFlag(
        "Stella API origin to sign out of (default: resolved server)",
      ),
    },
  },
});

const switchCommand = buildCommand<SwitchFlags, [], Context>({
  docs: {
    brief:
      "Switch the default organization for a server (no re-auth if already signed in)",
  },
  func: async function func(this: Context, flags) {
    const serverUrlResult = await resolveServerUrl({
      configDir: this.configDir,
      flagValue: flags.server,
    });
    if (Result.isError(serverUrlResult)) {
      return new CliCommandError(
        serverUrlResult.error.message,
        EXIT_CODES.auth,
      );
    }

    const result = await switchOrg(
      this.configDir,
      serverUrlResult.value,
      flags.org,
    );
    if (Result.isError(result)) {
      return new CliCommandError(result.error.message, EXIT_CODES.auth);
    }

    this.process.stdout.write(
      `Default organization for ${serverUrlResult.value} is now ${result.value.orgId}.\n`,
    );
    return undefined;
  },
  parameters: {
    flags: {
      org: requiredStringFlag("Organization to switch to"),
      server: stringFlag("Stella API origin (default: resolved server)"),
    },
  },
});

export const authRoute: RouteMap<Context> = buildRouteMap({
  docs: { brief: "Manage stella authentication" },
  routes: {
    login: loginCommand,
    logout: logoutCommand,
    switch: switchCommand,
    whoami: whoamiCommand,
  },
});
