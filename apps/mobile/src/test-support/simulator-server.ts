import { mobileRedirectUri } from "@stll/api-contract/mobile-client";

import { deriveCodeChallenge } from "../connection/pkce";
import { unsignedIdToken } from "../connection/test-support/id-token";
import { webCrypto } from "../connection/test-support/web-crypto";

const LOOK_THREAD = "11111111-1111-4111-8111-111111111111";
// A disposable identity for an empty simulator. Only the simulator's app
// receives the callback. Nothing here contacts an upstream account or model.
export const startSimulatorServer = (port: number) => {
  const client = "simulator";
  const redirect = mobileRedirectUri("development");
  const refresh = crypto.randomUUID();
  const access = crypto.randomUUID();
  let grant: { code: string; challenge: string } | undefined;
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request, server) {
      const { pathname, searchParams } = new URL(request.url);
      const issuer = server.url.origin;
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
            return new Response(null, { status: 400 });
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
          const kind = fields.get("grant_type");
          if (
            kind === "authorization_code" &&
            grant &&
            fields.get("code") === grant.code &&
            fields.get("redirect_uri") === redirect &&
            (await deriveCodeChallenge(
              webCrypto,
              fields.get("code_verifier") ?? "",
            )) === grant.challenge
          ) {
            grant = undefined;
          } else if (
            kind !== "refresh_token" ||
            fields.get("refresh_token") !== refresh
          ) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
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
      if (request.method === "PATCH" && pathname.startsWith("/v1/tasks/")) {
        return Response.json({ updatedAt: new Date().toISOString() });
      }
      if (
        request.method !== "GET" ||
        request.headers.get("authorization") !== `Bearer ${access}`
      ) {
        return new Response(null, { status: 404 });
      }
      if (pathname === "/v1/tasks") {
        const names = ["Send the summary", "Call the counterparty", "Check the register", "Prepare the hearing", "Review the lease", "Draft the reply", "Collect the signatures", "Archive the file", "Update the contact", "Read the decision", "Plan the meeting", "File the statement", "Order the extract", "Close the matter"];
        return Response.json({
          nextCursor: null,
          items: names.map((name, index) => ({
            id: `task-${index}`,
            name,
            status: "open",
            dueDate: index === 0 ? "2026-10-30" : null,
            matterId: "matter-1",
            matterName: "Example matter",
            matterReference: null,
            updatedAt: "2026-12-01T10:00:00.000Z",
          })),
        });
      }
      if (pathname === `/v1/chat/threads/${LOOK_THREAD}/messages`) {
        return Response.json({
          messages: Array.from({ length: 16 }, (_, index) => ({
            id: `m${index}`,
            role: index % 2 === 0 ? "user" : "assistant",
            createdAt: "2026-12-01T10:00:00.000Z",
            edited: false,
            revision: 1,
            parts: [{ type: "text", content: `Message ${index}. The parties agree on the terms set out below, and each of them keeps one signed copy of this agreement.` }],
          })),
          olderCursor: null,
          access: { type: "owner", sharing: "private" },
          authorship: { type: "owner" },
          runTarget: { kind: "cloud", approvals: "ask" },
          runTargetSource: "available",
        });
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
