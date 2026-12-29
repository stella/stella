import { mobileRedirectUri } from "@stll/api-contract/mobile-client";

import { deriveCodeChallenge } from "../connection/pkce";
import { unsignedIdToken } from "../connection/test-support/id-token";
import { webCrypto } from "../connection/test-support/web-crypto";

// A disposable identity for an empty simulator. Only the simulator's app
// receives the callback. Nothing here contacts an upstream account or model.
// Every request leaves one line: method, path, status and, where the sign-in
// turns on it, the reason. Codes, tokens and query strings stay out of it.
export const startSimulatorServer = (
  port: number,
  log: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
) => {
  const client = "simulator";
  const redirect = mobileRedirectUri("development");
  const refresh = crypto.randomUUID();
  const access = crypto.randomUUID();
  let grant: { code: string; challenge: string } | undefined;
  const replaced = new Set<string>();

  const codeRefusal = async (fields: URLSearchParams) => {
    const code = fields.get("code") ?? "";
    if (replaced.has(code)) {
      return "the code was replaced before it was used";
    }
    if (grant?.code !== code) {
      return "the code is unknown or used";
    }
    if (fields.get("redirect_uri") !== redirect) {
      return "another redirect address";
    }
    const challenge = await deriveCodeChallenge(
      webCrypto,
      fields.get("code_verifier") ?? "",
    );
    return challenge === grant.challenge
      ? undefined
      : "the verifier does not fit the code";
  };

  const answer = async (
    request: Request,
    issuer: string,
    note: (reason: string) => void,
  ): Promise<Response> => {
    const { pathname, searchParams } = new URL(request.url);
    switch (pathname) {
      case "/v1/auth/capabilities":
        return Response.json({
          emailOtp: true,
          localPassword: false,
          social: { apple: false, google: false, microsoft: false },
        });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          registration_endpoint: `${issuer}/register`,
          token_endpoint: `${issuer}/token`,
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        });
      case "/register":
        return Response.json({ client_id: client }, { status: 201 });
      case "/authorize": {
        const challenge = searchParams.get("code_challenge");
        const state = searchParams.get("state");
        if (
          !challenge ||
          !state ||
          searchParams.get("client_id") !== client ||
          searchParams.get("redirect_uri") !== redirect
        ) {
          note("the request does not fit this client");
          return new Response(null, { status: 400 });
        }
        if (grant) {
          replaced.add(grant.code);
          note("replaced a code before it was used");
        }
        grant = { code: crypto.randomUUID(), challenge };
        const callback = new URL(redirect);
        callback.search = new URLSearchParams({
          code: grant.code,
          state,
          iss: issuer,
        }).toString();
        return new Response(null, {
          status: 302,
          headers: { Location: callback.href },
        });
      }
      case "/token": {
        const fields = new URLSearchParams(await request.text());
        let refusal: string | undefined;
        if (fields.get("grant_type") === "authorization_code") {
          refusal = await codeRefusal(fields);
        } else if (
          fields.get("grant_type") !== "refresh_token" ||
          fields.get("refresh_token") !== refresh
        ) {
          refusal = "neither a code nor this session's refresh token";
        }
        if (refusal !== undefined) {
          note(refusal);
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (fields.get("grant_type") === "authorization_code") {
          grant = undefined;
        }
        return Response.json({
          access_token: access,
          refresh_token: refresh,
          token_type: "Bearer",
          expires_in: 3600,
          id_token: unsignedIdToken({
            iss: issuer,
            aud: client,
            sub: "simulator-user",
          }),
        });
      }
      default:
        break;
    }
    if (
      request.method !== "GET" ||
      request.headers.get("authorization") !== `Bearer ${access}`
    ) {
      return new Response(null, { status: 404 });
    }
    if (pathname === "/v1/me/role") {
      return Response.json({ role: "owner" });
    }
    if (pathname === "/v1/chat/runs/active") {
      return Response.json({ items: [], nextCursor: null });
    }
    if (pathname === "/v1/chat/threads") {
      return Response.json({ global: [], nextCursor: null, workspaces: [] });
    }
    if (
      pathname.startsWith("/v1/chat/threads/") &&
      pathname.endsWith("/messages") &&
      searchParams.get("allowMissingThread") === "true"
    ) {
      return Response.json({
        messages: [],
        olderCursor: null,
        access: { type: "owner", sharing: "private" },
        authorship: { type: "owner" },
        runTarget: { kind: "cloud", approvals: "ask" },
        runTargetSource: "available",
      });
    }
    return new Response(null, { status: 404 });
  };

  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request, server) {
      const reasons: string[] = [];
      const response = await answer(request, server.url.origin, (reason) => {
        reasons.push(`: ${reason}`);
      });
      const { pathname } = new URL(request.url);
      log(
        `Journey server: ${request.method} ${pathname} ${response.status}${reasons.join("")}`,
      );
      return response;
    },
  });
};

if (import.meta.main) {
  const { runSimulator } = await import("../../scripts/sim");
  const account = startSimulatorServer(0);
  try {
    process.exitCode = await runSimulator([], {
      server: account.url.origin,
      port: "49631",
    });
  } finally {
    await account.stop(true);
  }
}
