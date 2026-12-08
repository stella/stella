import { describe, expect, test } from "bun:test";

import { PRODUCTION_SESSION_COOKIE_NAME } from "@stll/api-contract/session-cookie";

import { rootRedirect, rootRedirectPolicyFor } from "@/root-redirect";
import type { RootRedirectPolicy } from "@/root-redirect";

const SERVER_POLICY = {
  type: "server",
  sessionCookieName: PRODUCTION_SESSION_COOKIE_NAME,
} as const satisfies RootRedirectPolicy;

const request = (
  path: string,
  {
    method = "GET",
    cookie,
  }: { method?: string; cookie?: string | undefined } = {},
) =>
  new Request(`https://stella.test${path}`, {
    method,
    headers: cookie === undefined ? {} : { Cookie: cookie },
  });

describe("rootRedirectPolicyFor", () => {
  test("a production server behind the API's origin answers the root", () => {
    expect(
      rootRedirectPolicyFor({
        serverBuild: "production",
        browserApi: "same-origin",
      }),
    ).toEqual({
      type: "server",
      sessionCookieName: "__Secure-better-auth.session_token",
    });
  });

  test("a dev server or a cross-origin API leaves the root to the browser", () => {
    expect(
      rootRedirectPolicyFor({
        serverBuild: "development",
        browserApi: "same-origin",
      }),
    ).toEqual({ type: "client" });
    expect(
      rootRedirectPolicyFor({
        serverBuild: "production",
        browserApi: "cross-origin",
      }),
    ).toEqual({ type: "client" });
  });
});

describe("rootRedirect", () => {
  const sessionCookie = `theme=dark; ${PRODUCTION_SESSION_COOKIE_NAME}=signed.value`;

  test.each([
    ["with a session cookie", sessionCookie, "/chat"],
    [
      "with only the session cookie",
      `${PRODUCTION_SESSION_COOKIE_NAME}=v`,
      "/chat",
    ],
    ["without a cookie", undefined, "/auth"],
    ["with other cookies", "theme=dark; better-auth.session_token=v", "/auth"],
    [
      "with an emptied session cookie",
      `${PRODUCTION_SESSION_COOKIE_NAME}=`,
      "/auth",
    ],
    [
      "with a cookie whose name only ends like the session's",
      `x${PRODUCTION_SESSION_COOKIE_NAME}=v`,
      "/auth",
    ],
  ])("a GET of / %s is redirected, query kept", (_, cookie, target) => {
    for (const [search, expected] of [
      ["", target],
      ["?x=1&redirectTo=%2Flaw", `${target}?x=1&redirectTo=%2Flaw`],
    ] as const) {
      const response = rootRedirect(
        request(`/${search}`, { cookie }),
        SERVER_POLICY,
      );
      expect(response?.status).toBe(302);
      expect(response?.headers.get("Location")).toBe(expected);
      expect(response?.headers.get("Vary")).toBe("Cookie");
      expect(response?.body).toBeNull();
    }
  });

  test("a HEAD of / is answered like a GET", () => {
    const response = rootRedirect(
      request("/?x=1", { method: "HEAD", cookie: sessionCookie }),
      SERVER_POLICY,
    );
    expect(response?.status).toBe(302);
    expect(response?.headers.get("Location")).toBe("/chat?x=1");
  });

  test("other methods and paths are not answered", () => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      expect(
        rootRedirect(
          request("/", { method, cookie: sessionCookie }),
          SERVER_POLICY,
        ),
      ).toBeNull();
    }
    for (const path of ["/chat", "/auth", "/law/", "//", "/index.html"]) {
      expect(rootRedirect(request(path), SERVER_POLICY)).toBeNull();
    }
  });

  test("the client policy never answers", () => {
    expect(
      rootRedirect(request("/", { cookie: sessionCookie }), { type: "client" }),
    ).toBeNull();
  });
});
