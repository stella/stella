import { Result } from "better-result";
// Orchestrates `stella auth login`: PKCE authorization-code flow against
// stella's own oauthProvider, with a loopback listener as the primary
// transport and a manual URL/code paste as the fallback for headless
// environments (see module comments in `loopback-listener.ts` and
// `manual-callback.ts`).
import { createInterface } from "node:readline/promises";
import { Temporal } from "temporal-polyfill/full";

import { openInBrowser } from "./browser-open.js";
import { cliClientMetadataUrl } from "./client-metadata-document.js";
import {
  CLI_IDENTITY_SCOPES,
  getMcpResourceUrl,
  LOGIN_TIMEOUT_MS,
  LOOPBACK_REDIRECT_URI,
} from "./constants.js";
import type { StoredCredential } from "./credential-store.js";
import {
  ClientDocumentUnsupportedError,
  MissingOrgClaimError,
} from "./errors.js";
import type { CliAuthError, LoopbackTimeoutError } from "./errors.js";
import { decodeAccessTokenClaims, decodeIdTokenClaims } from "./jwt.js";
import {
  startLoopbackListener,
  toLoopbackCallbackError,
} from "./loopback-listener.js";
import type { LoopbackCallback, SignInOutcome } from "./loopback-listener.js";
import { parseManualCallbackInput } from "./manual-callback.js";
import { discoverAuthorizationServerMetadata } from "./oauth-metadata.js";
import type { AuthorizationServerMetadata } from "./oauth-metadata.js";
import { persistLogin } from "./persist-login.js";
import { createAuthorizationState, createPkcePair } from "./pkce.js";
import { negotiateOAuthScopes } from "./scope-negotiation.js";
import { resolveServerUrl } from "./server-resolution.js";
import { redeemAuthorizationCode } from "./token-exchange.js";

export type LoginOptions = {
  readonly configDir: string;
  readonly orgHint: string | undefined;
  /**
   * `stella:*` scopes to request. `login` adds `CLI_IDENTITY_SCOPES` itself,
   * so no caller (or `--scopes` value) can drop `offline_access` and end up
   * with a session that cannot refresh.
   */
  readonly resourceScopes: readonly string[];
  readonly requiredScopes: readonly string[];
  readonly serverFlag: string | undefined;
};

export type LoginSuccess = {
  readonly organizationNotice?: string;
  readonly serverUrl: string;
  readonly orgId: string;
  readonly grantedScopes: string;
  readonly expiresAt: number;
  readonly hasRefreshToken: boolean;
};

// The process boundaries `login` crosses. The browser opener and loopback
// listener are injectable so a test never spawns a browser or depends on a
// free port, without replacing either module for the whole test process.
export type LoginBoundaries = {
  readonly openInBrowser: typeof openInBrowser;
  readonly startLoopbackListener: typeof startLoopbackListener;
};

const defaultLoginBoundaries: LoginBoundaries = {
  openInBrowser,
  startLoopbackListener,
};

type Io = LoginBoundaries & {
  readonly print: (line: string) => void;
  readonly promptLine: (question: string) => Promise<string>;
};

const buildIo = (process: NodeJS.Process, boundaries: LoginBoundaries): Io => ({
  ...boundaries,
  print: (line) => {
    process.stdout.write(`${line}\n`);
  },
  promptLine: async (question) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
});

const buildAuthorizeUrl = (input: {
  authorizationEndpoint: string;
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  resource: string;
  scopes: readonly string[];
  state: string;
}): string => {
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", input.state);
  url.searchParams.set("resource", input.resource);
  if (input.scopes.length > 0) {
    url.searchParams.set("scope", input.scopes.join(" "));
  }
  return url.toString();
};

/**
 * The CLI's fixed public client id on this server: the URL of the client
 * metadata document the server publishes for it, on the issuer's origin. The
 * CLI never registers a client of its own: the server shows a registered
 * client as an unverified app, whatever name it gives.
 */
const resolveClientId = (
  serverUrl: string,
  metadata: AuthorizationServerMetadata,
): Result<string, ClientDocumentUnsupportedError> => {
  const documentClientId =
    metadata.client_id_metadata_document_supported === true
      ? cliClientMetadataUrl(metadata.issuer)
      : undefined;
  return documentClientId
    ? Result.ok(documentClientId)
    : Result.err(
        new ClientDocumentUnsupportedError({
          message: `${serverUrl} cannot identify the stella CLI: its authorization server needs an https issuer that accepts client metadata documents. Use an API key (STELLA_API_KEY) for this server instead.`,
          serverUrl,
        }),
      );
};

const isLoopbackCallback = (
  value: LoopbackCallback | LoopbackTimeoutError,
): value is LoopbackCallback => "kind" in value;

type AuthorizationCode = {
  readonly code: string;
  /** Null for a pasted code. */
  readonly organizationName: string | null;
  readonly redirectUri: string;
  /**
   * Tells the browser that delivered the code how sign-in ended. Only the
   * loopback redirect has a browser waiting; a pasted code has none.
   */
  readonly answerBrowser: (outcome: SignInOutcome) => Promise<void>;
};

const noBrowserWaiting = async (): Promise<void> => {
  // A pasted code has no browser waiting for the outcome.
};

const awaitManualCode = async (
  io: Io,
  redirectUri: string,
  expectedState: string,
): Promise<Result<AuthorizationCode, CliAuthError>> => {
  const pasted = await io.promptLine("Paste the redirected URL or code: ");
  const parsed = parseManualCallbackInput(pasted);
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }

  if (parsed.value.state && parsed.value.state !== expectedState) {
    return Result.err(
      toLoopbackCallbackError({ error: "invalid_state", kind: "error" }),
    );
  }

  return Result.ok({
    answerBrowser: noBrowserWaiting,
    code: parsed.value.code,
    organizationName: null,
    redirectUri,
  });
};

type AwaitAuthorizationCodeOptions = {
  io: Io;
  authorizeUrl: string;
  redirectUri: string;
  listener: Awaited<ReturnType<typeof startLoopbackListener>>;
  expectedState: string;
};

/**
 * Waits for the loopback callback, falling back to manual paste if the
 * listener never fires. `redirectUri` must be whichever URI was actually
 * used to build the authorize request (the listener's port-specific one, or
 * the portless default when no listener could be started) — the token
 * endpoint later requires an exact match (RFC 6749 S4.1.3).
 */
const awaitAuthorizationCode = async ({
  io,
  authorizeUrl,
  redirectUri,
  listener,
  expectedState,
}: AwaitAuthorizationCodeOptions): Promise<
  Result<AuthorizationCode, CliAuthError>
> => {
  io.print("Opening the stella sign-in page in your browser:");
  io.print(`  ${authorizeUrl}`);
  // Awaiting is safe (and required to react to a failed launch): the loopback
  // listener is already bound by the time we get here, so a redirect that
  // arrives while the opener is still settling is queued, not missed.
  const launch = await io.openInBrowser(authorizeUrl);

  if (!listener) {
    io.print(
      "Could not start a local listener; complete sign-in in any browser, then paste the redirected URL (or just the code) below.",
    );
    return awaitManualCode(io, redirectUri, expectedState);
  }

  if (launch.status === "failed") {
    // Definitely no usable browser here (headless server, SSH session,
    // container, agent sandbox). Waiting out the full loopback timeout first
    // would strand the user for minutes on a callback that can never arrive,
    // so fall back to the manual paste immediately.
    //
    // Only `failed` diverts. An `unknown` launch — the opener had not settled
    // within its timeout, as a slow desktop portal or an `xdg-open` that lives
    // as long as the browser both do — very likely DID open a browser, so it
    // falls through to the loopback wait, which has its own timeout fallback.
    //
    // Closing first is required, not tidiness: the listener is an open
    // `http.Server` with no `unref()`, so leaving it bound keeps the event loop
    // alive and the CLI never exits, even once the pasted code succeeds.
    listener.close();
    io.print(
      "Could not open a browser on this machine; complete sign-in in any browser, then paste the redirected URL (or just the code) below.",
    );
    return awaitManualCode(io, redirectUri, expectedState);
  }

  const result = await listener.waitForCallback(LOGIN_TIMEOUT_MS);

  if (!isLoopbackCallback(result)) {
    listener.close();
    // Timed out waiting locally: the browser most likely isn't reachable
    // from this machine (SSH/remote dev/agent sandbox). Fall back to manual.
    io.print(
      "Timed out waiting for the browser. If you're running headless, complete sign-in in any browser, then paste the redirected URL (or just the code) below.",
    );
    return awaitManualCode(io, redirectUri, expectedState);
  }

  if (result.kind === "error") {
    listener.close();
    return Result.err(toLoopbackCallbackError(result));
  }

  if (result.state !== expectedState) {
    listener.close();
    return Result.err(
      toLoopbackCallbackError({ error: "invalid_state", kind: "error" }),
    );
  }

  // The listener stays open: the browser waits on the redirect until `login`
  // reports whether the code was exchanged and the credential saved.
  return Result.ok({
    answerBrowser: listener.finish,
    code: result.code,
    organizationName: result.organizationName,
    redirectUri,
  });
};

/** Redeems the code and builds the credential `persistLogin` stores. */
const redeemForCredential = async (input: {
  readonly authorization: AuthorizationCode;
  readonly clientId: string;
  readonly codeVerifier: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly orgHint: string | undefined;
  readonly scopes: readonly string[];
  readonly serverUrl: string;
}): Promise<
  Result<{ stored: StoredCredential; method: string | undefined }, CliAuthError>
> =>
  await Result.gen(async function* redeemGen() {
    const { serverUrl } = input;
    const token = yield* Result.await(
      redeemAuthorizationCode({
        clientId: input.clientId,
        code: input.authorization.code,
        codeVerifier: input.codeVerifier,
        metadata: input.metadata,
        redirectUri: input.authorization.redirectUri,
        resource: getMcpResourceUrl(serverUrl),
      }),
    );

    const claims = decodeAccessTokenClaims(token.access_token);
    if (!claims?.org_id) {
      return Result.err(
        new MissingOrgClaimError({
          message:
            "The access token has no org_id claim, so the CLI cannot tell which organization was granted. Re-run `stella auth login` and make sure an organization is active when you reach the consent screen.",
          serverUrl,
        }),
      );
    }

    // The access token carries no email or name, so account identity comes
    // from the `id_token` the token endpoint returns alongside it.
    const identity = token.id_token
      ? decodeIdTokenClaims(token.id_token)
      : undefined;

    // `--org` finds a credential by its label, so what the person typed stays.
    const orgLabel = input.orgHint ?? input.authorization.organizationName;

    const now = Temporal.Now.instant().epochMilliseconds;
    const credential: StoredCredential = {
      accessToken: token.access_token,
      clientId: input.clientId,
      createdAt: now,
      ...(identity?.email ? { email: identity.email } : {}),
      expiresAt: now + token.expires_in * 1000,
      ...(identity?.name ? { name: identity.name } : {}),
      orgId: claims.org_id,
      ...(orgLabel ? { orgLabel } : {}),
      refreshToken: token.refresh_token,
      scope: token.scope ?? claims.scope ?? input.scopes.join(" "),
      serverUrl,
      tokenType: token.token_type,
      updatedAt: now,
    };
    return Result.ok({
      stored: credential,
      method: token.stella_sign_in_method,
    });
  });

// Sequential steps with different Ok types chained via `Result.gen` +
// `yield* Result.await(...)` (see AGENTS.md's Error Handling conventions):
// this avoids re-wrapping every intermediate error result by hand.
export const login = async (
  process: NodeJS.Process,
  options: LoginOptions,
  boundaries: LoginBoundaries = defaultLoginBoundaries,
): Promise<Result<LoginSuccess, CliAuthError>> =>
  await Result.gen(async function* loginGen() {
    const io = buildIo(process, boundaries);

    const serverUrl = yield* Result.await(
      resolveServerUrl({
        configDir: options.configDir,
        flagValue: options.serverFlag,
      }),
    );
    const metadata = yield* Result.await(
      discoverAuthorizationServerMetadata(serverUrl),
    );
    const scopes = yield* negotiateOAuthScopes({
      advertisedScopes: metadata.scopes_supported,
      requestedScopes: [...CLI_IDENTITY_SCOPES, ...options.resourceScopes],
      requiredScopes: options.requiredScopes,
    });
    const clientId = yield* resolveClientId(serverUrl, metadata);

    const { codeChallenge, codeVerifier } = createPkcePair();
    const state = createAuthorizationState();

    if (options.orgHint) {
      io.print(
        `If prompted to select an organization in the browser, choose: ${options.orgHint} (the CLI cannot preselect it for you; org selection happens in the browser UI).`,
      );
    }

    // Start the listener before building the authorize URL: the redirect_uri
    // sent to the authorization server must be whichever one the browser
    // will actually be redirected back to (the listener's ephemeral port, or
    // the portless default if binding failed), and it must stay identical
    // through to the token exchange.
    const listener = await io.startLoopbackListener({ expectedState: state });
    const redirectUri = listener?.redirectUri ?? LOOPBACK_REDIRECT_URI;

    const authorizeUrl = buildAuthorizeUrl({
      authorizationEndpoint: metadata.authorization_endpoint,
      clientId,
      codeChallenge,
      redirectUri,
      resource: getMcpResourceUrl(serverUrl),
      scopes,
      state,
    });

    const authorization = yield* Result.await(
      awaitAuthorizationCode({
        io,
        authorizeUrl,
        redirectUri,
        listener,
        expectedState: state,
      }),
    );

    const credential = await redeemForCredential({
      authorization,
      clientId,
      codeVerifier,
      metadata,
      orgHint: options.orgHint,
      scopes,
      serverUrl,
    });
    if (Result.isError(credential)) {
      await authorization.answerBrowser({ kind: "failed", step: "exchange" });
      return Result.err(credential.error);
    }

    const { stored, method } = credential.value;
    const saved = await persistLogin({
      configDir: options.configDir,
      credential: stored,
    });
    if (Result.isError(saved)) {
      await authorization.answerBrowser({ kind: "failed", step: "save" });
      return Result.err(saved.error);
    }

    // Only now, with the credential on disk, may the browser say "Signed in".
    await authorization.answerBrowser({
      kind: "signed_in",
      ...(stored.email ? { email: stored.email } : {}),
    });

    const createScope = "stella:organization_create";
    const limited =
      scopes.includes(createScope) &&
      !stored.scope.split(" ").includes(createScope);
    const organization = authorization.organizationName ?? stored.orgId;
    const notice =
      method === undefined
        ? `This app can work with ${organization} only.`
        : `This app can work with ${organization}; to create a new organization, sign in with ${method} and connect it again.`;
    return Result.ok({
      ...(limited ? { organizationNotice: notice } : {}),
      expiresAt: stored.expiresAt,
      grantedScopes: stored.scope,
      hasRefreshToken: Boolean(stored.refreshToken),
      orgId: stored.orgId,
      serverUrl,
    });
  });
