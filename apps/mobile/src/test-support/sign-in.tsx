import { act } from "react";
import { createRoot } from "react-dom/client";

import { panic, Result } from "better-result";

import { mobileClientMetadataUrl } from "@stll/api-contract/mobile-client";

import { SessionProvider, useSession } from "@/connection/session-provider";
import { unsignedIdToken } from "@/connection/test-support/id-token";
import { device } from "@/test-support/device-modules";

const SERVER = "https://stella.example.test";
const METADATA = {
  issuer: SERVER,
  authorization_endpoint: `${SERVER}/oauth2/authorize`,
  token_endpoint: `${SERVER}/oauth2/token`,
  revocation_endpoint: `${SERVER}/oauth2/revoke`,
  code_challenge_methods_supported: ["S256"],
  client_id_metadata_document_supported: true,
};

/** Answers a sign-in and refuses everything else; nothing reaches the network. */
const answer = (url: string): Response => {
  switch (url) {
    case `${SERVER}/.well-known/oauth-authorization-server`:
      return Response.json(METADATA);
    case METADATA.token_endpoint:
      return Response.json({
        access_token: "access-1",
        expires_in: 900,
        token_type: "Bearer",
        refresh_token: "refresh-1",
        id_token: unsignedIdToken({
          iss: SERVER,
          aud: mobileClientMetadataUrl(SERVER),
          sub: "user-1",
        }),
      });
    default:
      return new Response(null, { status: 404 });
  }
};

type SignIn = ReturnType<typeof useSession>["signIn"];

const Holder = ({ hold }: { hold: (signIn: SignIn) => void }) => {
  hold(useSession().signIn);
  return null;
};

/**
 * Signs the person in the way the app does. Whether someone is signed in
 * outlives every screen, so a test that ends the session would leave the next
 * one signed out: call this before each. Import it after the device's modules.
 */
export const signInForTest = async () => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) =>
      await Promise.resolve(
        answer(input instanceof Request ? input.url : String(input)),
      ),
    { preconnect: () => undefined },
  );
  device.openAuthSession = async (authorizeUrl, redirectUri) => {
    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", "code-1");
    redirect.searchParams.set(
      "state",
      new URL(authorizeUrl).searchParams.get("state") ?? "",
    );
    return await Promise.resolve({
      type: "success" as const,
      url: redirect.toString(),
    });
  };
  const held: SignIn[] = [];
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <SessionProvider>
        <Holder
          hold={(signIn) => {
            held.push(signIn);
          }}
        />
      </SessionProvider>,
    );
    // The provider first waits for the session the device kept.
    await Promise.resolve();
  });
  const signIn = held.at(-1) ?? panic("The session provider drew nothing");
  await act(async () => {
    const signedIn = await signIn(SERVER);
    if (Result.isError(signedIn)) {
      panic("The stand-in server refused the sign-in", signedIn.error);
    }
  });
  act(() => {
    root.unmount();
  });
};
