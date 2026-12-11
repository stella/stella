import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { createUserFileLinks, USER_FILE_RENDITION } from "./user-file-image";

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

const EXPIRES_AT = Date.parse("2026-12-11T15:15:00.000Z");

/**
 * The API's link route, answering each ask with a fresh signed link that
 * stops working at `EXPIRES_AT`, or refusing while `down`.
 */
const linkRoute = () => {
  const asked: {
    path: string;
    delivery: string | null;
    authorization: string | null;
    redirect: RequestRedirect | undefined;
  }[] = [];
  const route = { down: false };
  const fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    asked.push({
      path: url.pathname,
      delivery: url.searchParams.get("delivery"),
      authorization: new Headers(init?.headers).get("Authorization"),
      redirect: init?.redirect,
    });
    if (route.down) {
      return Response.json({ message: "Unavailable" }, { status: 503 });
    }
    return Response.json({
      url: `https://storage.example.com${url.pathname}?X-Amz-Signature=${String(asked.length)}`,
      expiresAt: new Date(EXPIRES_AT).toISOString(),
    });
  };
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const source = createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
  return { asked, fetch, route, source };
};

const THUMBNAIL = {
  fileId: "file 7",
  rendition: USER_FILE_RENDITION.thumbnail,
};

describe("a thread's file links", () => {
  test("signs only the request to the API, which answers the storage link itself", async () => {
    const api = linkRoute();
    const links = createUserFileLinks({ ...api, now: () => 0 });
    const link = (await links.link(THUMBNAIL)).unwrap();
    expect(link).toBe(
      "https://storage.example.com/v1/user-files/file%207/thumbnail?X-Amz-Signature=1",
    );
    expect(link).not.toContain("access-0");
    expect(api.asked).toEqual([
      {
        path: "/v1/user-files/file%207/thumbnail",
        delivery: "link",
        authorization: "Bearer access-0",
        redirect: undefined,
      },
    ]);
  });

  test("keeps a link until shortly before it stops working, then asks again", async () => {
    const api = linkRoute();
    let clock = EXPIRES_AT - 10 * 60_000;
    const links = createUserFileLinks({ ...api, now: () => clock });
    const first = (await links.link(THUMBNAIL)).unwrap();
    // A thread scrolled back to asks nothing.
    expect((await links.link(THUMBNAIL)).unwrap()).toBe(first);
    expect(api.asked).toHaveLength(1);
    // The file itself is a link of its own.
    await links.link({ ...THUMBNAIL, rendition: USER_FILE_RENDITION.content });
    expect(api.asked).toHaveLength(2);

    // Within the last minute the link may run out before an image loads.
    clock = EXPIRES_AT - 30_000;
    const renewed = (await links.link(THUMBNAIL)).unwrap();
    expect(renewed).not.toBe(first);
    expect(api.asked).toHaveLength(3);
  });

  test("times a kept link on the phone's clock, so a phone behind the server keeps no expired link", async () => {
    const api = linkRoute();
    // The phone reads an hour behind the server that signed the link.
    let clock = EXPIRES_AT - 75 * 60_000;
    const links = createUserFileLinks({ ...api, now: () => clock });
    const first = (await links.link(THUMBNAIL)).unwrap();
    clock += 9 * 60_000;
    expect((await links.link(THUMBNAIL)).unwrap()).toBe(first);
    clock += 2 * 60_000;
    expect((await links.link(THUMBNAIL)).unwrap()).not.toBe(first);
    expect(api.asked).toHaveLength(2);
  });

  test("asks again for a link that was forgotten after it failed to load", async () => {
    const api = linkRoute();
    const links = createUserFileLinks({ ...api, now: () => 0 });
    const first = (await links.link(THUMBNAIL)).unwrap();
    links.forget(THUMBNAIL);
    expect((await links.link(THUMBNAIL)).unwrap()).not.toBe(first);
    expect(api.asked).toHaveLength(2);
  });

  test("asks once for a link many cards want at the same time", async () => {
    const api = linkRoute();
    const links = createUserFileLinks({ ...api, now: () => 0 });
    const answers = await Promise.all([
      links.link(THUMBNAIL),
      links.link(THUMBNAIL),
      links.link(THUMBNAIL),
    ]);
    expect(new Set(answers.map((answer) => answer.unwrap())).size).toBe(1);
    expect(api.asked).toHaveLength(1);
  });

  test("a refused link is the caller's to fall back from, and is asked for afresh", async () => {
    const api = linkRoute();
    const links = createUserFileLinks({ ...api, now: () => 0 });
    api.route.down = true;
    const refused = await links.link(THUMBNAIL);
    expect(Result.isError(refused)).toBe(true);
    api.route.down = false;
    expect(Result.isOk(await links.link(THUMBNAIL))).toBe(true);
    expect(api.asked).toHaveLength(2);
  });
});
