import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { CLI_CLIENT_METADATA_PATH } from "./client-metadata-document.js";
import { CLI_IDENTITY_SCOPES } from "./constants.js";
import { readCredentialFile } from "./credential-store.js";
import { login } from "./login.js";
import type { LoginBoundaries } from "./login.js";
import { startLoopbackListener } from "./loopback-listener.js";
import { resolveServerUrl } from "./server-resolution.js";

// `login()` is the orchestrator: it wires PKCE + discovery + the CLI's fixed
// client id + (loopback | manual) callback + token exchange + credential persistence. The
// pure pieces are covered by their own sibling tests; this file pins the
// *orchestration decisions* — which callback transport is chosen, that a state
// mismatch is rejected before any token is stored, that a token-exchange
// failure propagates, and that the persisted credential carries exactly what
// later commands need (scopes, org, refresh token).
//
// Two boundaries are injected. The loopback listener is delegated to the real
// implementation or forced to `undefined` (headless) per test; the browser
// opener never spawns a real browser and instead drives the callback the way a
// real browser redirect would.

let loopbackMode: "real" | "headless" = "real";
let onBrowserOpen: (authorizeUrl: string) => void | Promise<void> = () => {};
// Simulated launch outcome. `failed` models a machine with no usable browser
// (headless server, SSH, container) where the opener exits nonzero or fails to
// spawn; `unknown` models an opener that never settled within its timeout, as a
// slow desktop portal or a long-lived `xdg-open` does.
let browserLaunchStatus: "opened" | "failed" | "unknown" = "opened";

// Typed against the real functions, so a signature change in either boundary
// fails here instead of being absorbed by a fabricated module.
const boundaries: LoginBoundaries = {
  openInBrowser: async (url) => {
    await onBrowserOpen(url);
    return { status: browserLaunchStatus };
  },
  startLoopbackListener: async (options) =>
    loopbackMode === "headless"
      ? undefined
      : await startLoopbackListener(options),
};

const base64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const makeJwt = (claims: Record<string, unknown>): string =>
  `${base64url({ alg: "EdDSA", typ: "JWT" })}.${base64url(claims)}.sig`;

const jwtWithOrg = (orgId: string | undefined): string =>
  makeJwt({
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...(orgId ? { org_id: orgId } : {}),
    scope: "openid stella:read offline_access",
    sub: "user-1",
  });

const DEFAULT_SUPPORTED = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "stella:read",
  "stella:search",
];

/** stella's issuer in the tests: https, so it publishes the CLI's document. */
const ISSUER = "https://api.stella.example/api/auth";
const CLI_CLIENT_ID = `https://api.stella.example${CLI_CLIENT_METADATA_PATH}`;

type ProviderOptions = {
  readonly scopesSupported?: readonly string[];
  readonly issuer?: string;
  /** Whether discovery advertises client metadata document support. */
  readonly documentSupport?: boolean;
  readonly tokenResponse?: (body: URLSearchParams) => Response;
  readonly onTokenRequest?: () => void;
};

const okTokenResponse = (): Response =>
  new Response(
    JSON.stringify({
      access_token: jwtWithOrg("org-42"),
      expires_in: 900,
      // The access token carries no email/name; the id_token does.
      id_token: makeJwt({
        email: "person@example.com",
        name: "A Person",
        sub: "user-1",
      }),
      refresh_token: "refresh-abc",
      scope: "openid stella:read offline_access",
      token_type: "Bearer",
    }),
    { headers: { "Content-Type": "application/json" }, status: 200 },
  );

/**
 * In-process authorization server: discovery + token, routed by path. It also
 * offers dynamic registration, as stella does, to count that the CLI never
 * uses it.
 */
const startProvider = (options: ProviderOptions = {}) => {
  const counts = { registration: 0, token: 0 };
  const tokenRequests: URLSearchParams[] = [];
  const server = Bun.serve({
    fetch: async (request) => {
      const url = new URL(request.url);
      const origin = url.origin;
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          authorization_endpoint: `${origin}/authorize`,
          issuer: options.issuer ?? ISSUER,
          ...((options.documentSupport ?? true)
            ? { client_id_metadata_document_supported: true }
            : {}),
          registration_endpoint: `${origin}/register`,
          scopes_supported: options.scopesSupported ?? DEFAULT_SUPPORTED,
          token_endpoint: `${origin}/token`,
        });
      }
      if (url.pathname === "/register") {
        counts.registration += 1;
        return Response.json({ client_id: "registered-client" });
      }
      if (url.pathname === "/token") {
        counts.token += 1;
        options.onTokenRequest?.();
        const body = new URLSearchParams(await request.text());
        tokenRequests.push(body);
        return options.tokenResponse?.(body) ?? okTokenResponse();
      }
      return new Response("not found", { status: 404 });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return {
    close: () => {
      void server.stop(true);
    },
    counts,
    tokenRequests,
    url: server.url.origin,
  };
};

/** What the browser was answered on each loopback redirect it followed. */
type BrowserPage = { readonly status: number; readonly html: string };
let browserPages: Promise<BrowserPage | undefined>[] = [];

/**
 * Drives the loopback redirect the way a browser would after consent. Like a
 * real browser opener it does not wait for the page: the listener holds the
 * redirect open until `login` has used the code.
 */
const driveCallback =
  (
    options: { code?: string; organizationName?: string; state?: string } = {},
  ) =>
  (authorizeUrl: string): void => {
    const parsed = new URL(authorizeUrl);
    const redirectUri = parsed.searchParams.get("redirect_uri");
    if (!redirectUri) {
      return;
    }
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", options.code ?? "auth-code-1");
    callback.searchParams.set(
      "state",
      options.state ?? parsed.searchParams.get("state") ?? "",
    );
    if (options.organizationName !== undefined) {
      callback.searchParams.set("organization_name", options.organizationName);
    }
    browserPages.push(
      fetch(callback)
        .then(async (response) => ({
          html: await response.text(),
          status: response.status,
        }))
        // swallow-ok: a refused redirect has no page; callers assert the login result and stored token
        .catch(() => undefined),
    );
  };

/**
 * The heading of the page's outcome region when it shows `tone`, read as a
 * browser parses it; empty when the page shows another outcome.
 */
const outcomeHeading = async (
  page: BrowserPage | undefined,
  tone: "success" | "error",
) => {
  let heading = "";
  await new HTMLRewriter()
    .on(`[data-slot=outcome][data-tone=${tone}] > h1`, {
      text: (chunk) => {
        heading += chunk.text;
      },
    })
    .transform(new Response(page?.html ?? ""))
    .text();
  return heading;
};

/** A minimal fake process: captures stdout, optionally pre-feeds a stdin line. */
const makeProcess = (stdinLine?: string) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.resume();
  if (stdinLine !== undefined) {
    stdin.write(stdinLine);
  }
  const proc = { stdin, stdout };
  // SAFETY: `login` (via `buildIo`) only reads `stdin`/`stdout` off the process;
  // the PassThrough streams satisfy that structural slice.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double for the process slice login reads
  return proc as unknown as NodeJS.Process;
};

const baseOptions = (configDir: string, serverFlag: string) => ({
  configDir,
  orgHint: undefined,
  requiredScopes: ["openid", "stella:read"] as const,
  resourceScopes: ["stella:read"] as const,
  serverFlag,
});

describe("login orchestration", () => {
  let configDir: string;

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "stella-cli-login-"));
    loopbackMode = "real";
    onBrowserOpen = () => {};
    browserLaunchStatus = "opened";
    browserPages = [];
  });

  afterEach(async () => {
    await rm(configDir, { force: true, recursive: true });
  });

  afterAll(() => {
    loopbackMode = "real";
    onBrowserOpen = () => {};
    browserLaunchStatus = "opened";
  });

  test("loopback happy path persists a credential with org, scopes, and refresh token", async () => {
    const provider = startProvider();
    onBrowserOpen = (authorizeUrl) => {
      expect(new URL(authorizeUrl).searchParams.get("resource")).toBe(
        `${provider.url}/mcp/advanced`,
      );
      driveCallback()(authorizeUrl);
    };

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isOk(result)).toBe(true);
      if (Result.isOk(result)) {
        expect(result.value.orgId).toBe("org-42");
        expect(result.value.hasRefreshToken).toBe(true);
        expect(result.value.serverUrl).toBe(provider.url);
        expect(result.value.grantedScopes).toContain("offline_access");
      }

      // What every later command reads back off disk.
      const persisted = await readCredentialFile(configDir);
      const credential = persisted.credentials.at(0);
      expect(credential?.orgId).toBe("org-42");
      expect(credential?.refreshToken).toBe("refresh-abc");
      expect(credential?.scope).toContain("stella:read");
      expect(credential?.clientId).toBe(CLI_CLIENT_ID);
      // Account identity decoded from the id_token, which is the only place
      // the email and name arrive (the access token has neither).
      expect(credential?.email).toBe("person@example.com");
      expect(credential?.name).toBe("A Person");
      // The server's default org is set so `--org`-less commands resolve.
      expect(persisted.defaultOrgByServer[provider.url]).toBe("org-42");
    } finally {
      provider.close();
    }
  });

  test("keeps the name of the organization chosen in the browser, unless the person labelled it", async () => {
    const provider = startProvider();
    onBrowserOpen = driveCallback({ organizationName: "Example Organization" });
    try {
      for (const { orgHint, orgLabel } of [
        { orgHint: undefined, orgLabel: "Example Organization" },
        { orgHint: "example", orgLabel: "example" },
      ]) {
        const result = await login(
          makeProcess(),
          { ...baseOptions(configDir, provider.url), orgHint },
          boundaries,
        );
        expect(result.isOk()).toBe(true);
        const { credentials } = await readCredentialFile(configDir);
        expect(credentials.map((credential) => credential.orgLabel)).toEqual([
          orgLabel,
        ]);
      }
    } finally {
      provider.close();
    }
  });

  test("signs in as its fixed client id with PKCE and a loopback redirect, never registering", async () => {
    const provider = startProvider();
    const authorized: { url: URL | null } = { url: null };
    onBrowserOpen = (authorizeUrl) => {
      authorized.url = new URL(authorizeUrl);
      driveCallback()(authorizeUrl);
    };

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isOk(result)).toBe(true);
      const query = authorized.url?.searchParams;
      expect(query?.get("client_id")).toBe(CLI_CLIENT_ID);
      expect(query?.get("code_challenge_method")).toBe("S256");
      expect(query?.get("code_challenge")).toMatch(/^[\w-]{43}$/u);
      const redirect = new URL(query?.get("redirect_uri") ?? "");
      expect(`${redirect.protocol}//${redirect.hostname}`).toBe(
        "http://127.0.0.1",
      );
      expect(redirect.pathname).toBe("/callback");

      const exchange = provider.tokenRequests.at(0);
      expect(exchange?.get("client_id")).toBe(CLI_CLIENT_ID);
      expect(exchange?.get("code_verifier")).toMatch(/^[\w-]{43,128}$/u);
      expect(exchange?.get("redirect_uri")).toBe(query?.get("redirect_uri"));
      expect(provider.counts.registration).toBe(0);
    } finally {
      provider.close();
    }
  });

  test("refuses a server that cannot identify it by its document, without registering", async () => {
    for (const options of [
      { issuer: "http://localhost:3001/api/auth" },
      { documentSupport: false },
    ]) {
      const provider = startProvider(options);
      onBrowserOpen = driveCallback();

      try {
        const result = await login(
          makeProcess(),
          baseOptions(configDir, provider.url),
          boundaries,
        );

        expect(Result.isError(result)).toBe(true);
        if (Result.isError(result)) {
          expect(result.error._tag).toBe("ClientDocumentUnsupportedError");
        }
        expect(provider.counts.registration).toBe(0);
        expect(provider.counts.token).toBe(0);
      } finally {
        provider.close();
      }
    }
  });

  // Regression: login persisted the credential but never the default server,
  // so every later command (whoami included) failed with "No server
  // configured" unless `--server` was repeated on each one.
  test("persists the server as the default so later commands resolve it without --server", async () => {
    const provider = startProvider();
    onBrowserOpen = driveCallback();

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );
      expect(Result.isOk(result)).toBe(true);

      const resolved = await resolveServerUrl({
        configDir,
        flagValue: undefined,
        env: { STELLA_SERVER_URL: undefined },
      });
      expect(Result.isOk(resolved)).toBe(true);
      if (Result.isOk(resolved)) {
        expect(resolved.value).toBe(provider.url);
      }
    } finally {
      provider.close();
    }
  });

  // `--scopes` names resource scopes only; the identity set is the CLI's own
  // and must reach the authorization request whatever the caller asked for,
  // or the server issues no refresh token and no id_token.
  test("always requests the identity scopes alongside the resource scopes", async () => {
    const provider = startProvider();
    let requestedScope = "";
    onBrowserOpen = (authorizeUrl) => {
      requestedScope = new URL(authorizeUrl).searchParams.get("scope") ?? "";
      driveCallback()(authorizeUrl);
    };

    try {
      const result = await login(
        makeProcess(),
        {
          ...baseOptions(configDir, provider.url),
          resourceScopes: ["stella:read"],
        },
        boundaries,
      );
      expect(Result.isOk(result)).toBe(true);

      const scopes = requestedScope.split(" ");
      for (const identityScope of CLI_IDENTITY_SCOPES) {
        expect(scopes).toContain(identityScope);
      }
      expect(scopes).toContain("stella:read");
    } finally {
      provider.close();
    }
  });

  test("falls back to manual paste when no loopback listener can bind (headless)", async () => {
    loopbackMode = "headless";
    const provider = startProvider();

    try {
      // Headless: the browser opener cannot reach a local listener, so the user
      // pastes the code. A bare code (no state) is accepted.
      const result = await login(
        makeProcess("manual-code-xyz\n"),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isOk(result)).toBe(true);
      const persisted = await readCredentialFile(configDir);
      expect(persisted.credentials.at(0)?.orgId).toBe("org-42");
      expect(provider.counts.token).toBe(1);
    } finally {
      provider.close();
    }
  });

  // Regression: the launch result used to be discarded (`void openInBrowser`),
  // so a machine with a bound listener but no usable browser sat waiting on a
  // redirect that could never arrive until LOGIN_TIMEOUT_MS (5 minutes)
  // elapsed. The failed launch must divert to the manual paste straight away.
  test("falls back to manual paste immediately when the browser cannot be opened", async () => {
    browserLaunchStatus = "failed";
    const provider = startProvider();

    let callbackWaits = 0;
    let listenerCloses = 0;
    const failedBrowserBoundaries = {
      ...boundaries,
      startLoopbackListener: async () => ({
        port: 12_345,
        redirectUri: "http://127.0.0.1:12345/callback",
        waitForCallback: async () => {
          callbackWaits += 1;
          return {
            kind: "success",
            code: "unexpected-loopback",
            organizationName: null,
            state: "unused",
          } as const;
        },
        finish: async () => {},
        close: () => {
          listenerCloses += 1;
        },
      }),
    } satisfies LoginBoundaries;
    try {
      const result = await login(
        makeProcess("manual-code-xyz\n"),
        baseOptions(configDir, provider.url),
        failedBrowserBoundaries,
      );

      expect(Result.isOk(result)).toBe(true);
      expect(provider.counts.token).toBe(1);
      expect(callbackWaits).toBe(0);
      expect(listenerCloses).toBe(1);
    } finally {
      provider.close();
    }
  });

  // The opener returns `unknown` when it has not settled within its own
  // timeout, which is the normal shape of a slow desktop portal or an
  // `xdg-open` that lives as long as the browser. A browser almost certainly
  // did open, so this must NOT divert to the manual paste: doing so would
  // abandon a loopback redirect that is still on its way.
  test("keeps waiting on the loopback redirect when the launch is unknown", async () => {
    browserLaunchStatus = "unknown";
    const provider = startProvider();
    onBrowserOpen = driveCallback();

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isOk(result)).toBe(true);
      expect(provider.counts.token).toBe(1);
    } finally {
      provider.close();
    }
  });

  test("rejects a state mismatch before exchanging any token", async () => {
    const provider = startProvider();
    onBrowserOpen = driveCallback({ state: "attacker-supplied-state" });

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error._tag).toBe("LoopbackCallbackError");
      }
      // The forged callback must never reach the token endpoint...
      expect(provider.counts.token).toBe(0);
      // ...and no credential may be written.
      const persisted = await readCredentialFile(configDir);
      expect(persisted.credentials).toHaveLength(0);
    } finally {
      provider.close();
    }
  });

  test("propagates a token-exchange failure and writes no credential", async () => {
    const provider = startProvider({
      tokenResponse: () =>
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          headers: { "Content-Type": "application/json" },
          status: 400,
        }),
    });
    onBrowserOpen = driveCallback();

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error._tag).toBe("TokenExchangeError");
      }
      const persisted = await readCredentialFile(configDir);
      expect(persisted.credentials).toHaveLength(0);
    } finally {
      provider.close();
    }
  });

  test("rejects a token whose access token carries no org_id claim", async () => {
    const provider = startProvider({
      tokenResponse: () =>
        new Response(
          JSON.stringify({
            access_token: jwtWithOrg(undefined),
            expires_in: 900,
            refresh_token: "refresh-abc",
            token_type: "Bearer",
          }),
          { headers: { "Content-Type": "application/json" }, status: 200 },
        ),
    });
    onBrowserOpen = driveCallback();

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error._tag).toBe("MissingOrgClaimError");
      }
      const persisted = await readCredentialFile(configDir);
      expect(persisted.credentials).toHaveLength(0);
    } finally {
      provider.close();
    }
  });

  test("fails closed via scope negotiation when a required scope is unadvertised", async () => {
    // The server advertises scopes but not `stella:read`; negotiation must
    // abort before any authorization or token request happens.
    const provider = startProvider({
      scopesSupported: ["openid", "profile", "email"],
    });
    onBrowserOpen = driveCallback();

    try {
      const result = await login(
        makeProcess(),
        baseOptions(configDir, provider.url),
        boundaries,
      );

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error._tag).toBe("UnsupportedOAuthScopesError");
      }
      expect(provider.counts.registration).toBe(0);
      expect(provider.counts.token).toBe(0);
    } finally {
      provider.close();
    }
  });

  // The browser that delivered the code is answered only once `login` knows
  // how the sign-in ended, so it never reads "Signed in" for a sign-in that
  // then failed in the terminal.
  describe("the browser's answer", () => {
    test("shows success only after the code is exchanged and the credential saved", async () => {
      let browserAnswered = false;
      let browserAnsweredBeforeExchange: boolean | undefined;
      const provider = startProvider({
        onTokenRequest: () => {
          browserAnsweredBeforeExchange = browserAnswered;
        },
      });
      let credentialsWhenShown: Promise<number> | undefined;
      onBrowserOpen = (authorizeUrl) => {
        driveCallback()(authorizeUrl);
        // Read off disk the moment the page arrives, before `login` returns.
        credentialsWhenShown = browserPages.at(0)?.then(async () => {
          browserAnswered = true;
          return (await readCredentialFile(configDir)).credentials.length;
        });
      };

      try {
        const result = await login(
          makeProcess(),
          baseOptions(configDir, provider.url),
          boundaries,
        );

        expect(Result.isOk(result)).toBe(true);
        const page = await browserPages.at(0);
        expect(page?.status).toBe(200);
        expect(await outcomeHeading(page, "success")).toBe(
          "stella CLI is signed in",
        );
        // The account the ID token named, listed once the credential is saved.
        expect(page?.html).toContain("<bdi>person@example.com</bdi>");
        expect(browserAnsweredBeforeExchange).toBe(false);
        expect(await credentialsWhenShown).toBe(1);
      } finally {
        provider.close();
      }
    });

    test("shows the failure page, never success, when the exchange fails", async () => {
      const provider = startProvider({
        tokenResponse: () =>
          new Response(JSON.stringify({ error: "invalid_grant" }), {
            headers: { "Content-Type": "application/json" },
            status: 400,
          }),
      });
      onBrowserOpen = driveCallback();

      try {
        const result = await login(
          makeProcess(),
          baseOptions(configDir, provider.url),
          boundaries,
        );

        expect(Result.isError(result)).toBe(true);
        const page = await browserPages.at(0);
        expect(page?.status).toBe(500);
        expect(await outcomeHeading(page, "error")).toBe("Sign-in failed");
        expect(page?.html).toContain(
          "stella CLI could not finish signing in; your terminal shows why. To try again, run:",
        );
        expect(page?.html).not.toContain("stella CLI is signed in");
      } finally {
        provider.close();
      }
    });

    test("shows the not-saved page when the credential cannot be stored", async () => {
      const provider = startProvider();
      // A file where the configuration directory should be: every write fails.
      const unwritable = path.join(configDir, "not-a-directory");
      await writeFile(unwritable, "");
      onBrowserOpen = driveCallback();

      try {
        const result = await login(
          makeProcess(),
          baseOptions(unwritable, provider.url),
          boundaries,
        );

        expect(Result.isError(result)).toBe(true);
        expect(provider.counts.token).toBe(1);
        const page = await browserPages.at(0);
        expect(page?.status).toBe(500);
        expect(await outcomeHeading(page, "error")).toBe("Sign-in not saved");
        expect(page?.html).toContain(
          "stella CLI could not save your sign-in on this computer;",
        );
        expect(page?.html).not.toContain("stella CLI is signed in");
      } finally {
        provider.close();
      }
    });
  });
});
