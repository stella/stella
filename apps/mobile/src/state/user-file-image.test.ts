import { describe, expect, test } from "bun:test";

import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { USER_FILE_IMAGE, userFileImageSource } from "./user-file-image";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const source = () => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch: async () => new Response(null, { status: 500 }),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

describe("loading a chat file's image", () => {
  test("asks the API for the thumbnail with the session's token in a header, never in the address", async () => {
    const loaded = await userFileImageSource({
      fileId: "file 7",
      image: USER_FILE_IMAGE.thumbnail,
      source: source(),
    });
    expect(loaded.unwrap()).toEqual({
      uri: "https://stella.example.com/v1/user-files/file%207/thumbnail",
      headers: { Authorization: "Bearer access-0" },
    });
    expect(loaded.unwrap().uri).not.toContain("access-0");
  });
});
