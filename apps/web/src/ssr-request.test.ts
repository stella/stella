import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  publicToolDownloadPath,
  publicToolPath,
} from "@/lib/knowledge/public-tools-path";

import {
  isServerRenderRequest,
  isSsrDocumentRequest,
  NON_RENDER_PATHS,
} from "./ssr-request";

test("tool downloads bypass the SSR deadline even with document Accept headers", () => {
  for (const publicKnowledge of [false, true]) {
    for (const slug of [
      "contract-review-example",
      "legal-research",
      "translated%20tool",
    ]) {
      const path = publicToolDownloadPath(slug, { publicKnowledge });
      for (const suffix of ["", "/", "?download=1"]) {
        const request = new Request(`https://stella.test${path}${suffix}`, {
          headers: { Accept: "text/html" },
        });
        expect(isSsrDocumentRequest(request)).toBe(false);
      }
      expect(
        isSsrDocumentRequest(
          new Request(
            `https://stella.test${publicToolPath(slug, { publicKnowledge })}`,
            { headers: { Accept: "text/html" } },
          ),
        ),
      ).toBe(true);
    }
  }
});

test("SSR deadlines apply to public documents and browser GET navigations", () => {
  expect(
    isSsrDocumentRequest(
      new Request("https://stella.test/law/cases?country=cze&q=fixture"),
    ),
  ).toBe(true);
  expect(
    isSsrDocumentRequest(
      new Request("https://stella.test/auth", {
        headers: { Accept: "text/html" },
      }),
    ),
  ).toBe(true);
  expect(isSsrDocumentRequest(new Request("https://stella.test/auth"))).toBe(
    false,
  );
  expect(
    isSsrDocumentRequest(
      new Request("https://stella.test/law", {
        method: "POST",
        headers: { Accept: "text/html" },
      }),
    ),
  ).toBe(false);
});

const ROUTES_DIRECTORY = fileURLToPath(new URL("routes/", import.meta.url));

// A file route that answers with its own server handlers and has no page.
const serverRoutePaths = (): string[] =>
  [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: ROUTES_DIRECTORY })]
    .filter((file) => {
      const source = readFileSync(`${ROUTES_DIRECTORY}${file}`, "utf-8");
      return (
        /server:\s*\{\s*handlers/u.test(source) && !/\bcomponent:/u.test(source)
      );
    })
    .map(
      (file) =>
        `/${file
          .replace(/\.tsx?$/u, "")
          .replaceAll("[.]", "\u0000")
          .split(/[./]/u)
          .filter((segment) => segment !== "index" && !segment.startsWith("_"))
          .map((segment) =>
            segment.replace(/\{?\$\w+\}?/gu, "fixture").replace(/_$/u, ""),
          )
          .join("/")
          .replaceAll("\u0000", ".")}`,
    )
    .toSorted();

test("every file route that answers without a page is outside render admission, and every exempt path is one", () => {
  const paths = serverRoutePaths();
  expect(paths).toContain("/robots.txt");
  expect(paths).toContain("/sitemaps/law-statutes/fixture.xml");
  for (const pathname of paths) {
    for (const method of ["GET", "HEAD"]) {
      expect({
        pathname,
        method,
        renders: isServerRenderRequest(
          new Request(`https://stella.test${pathname}`, { method }),
        ),
      }).toEqual({ pathname, method, renders: false });
    }
  }
  // Each exempt path names a server route (server functions are not file
  // routes), so the list cannot quietly exempt a page.
  for (const rule of NON_RENDER_PATHS) {
    if (rule.path === "/_serverFn") {
      continue;
    }
    expect({
      rule: rule.path,
      matched: paths.some((pathname) =>
        rule.type === "exact"
          ? pathname === rule.path
          : pathname.startsWith(`${rule.path}/`),
      ),
    }).toEqual({ rule: rule.path, matched: true });
  }
});

test("every page GET or HEAD takes a render slot, whatever it accepts; other methods do not", () => {
  for (const pathname of [
    "/law/cze/statutes/fixture",
    "/law/svk/cases/fixture",
    "/workspaces",
    "/auth",
  ]) {
    for (const accept of ["text/html", "*/*", "application/json"]) {
      for (const method of ["GET", "HEAD"]) {
        expect(
          isServerRenderRequest(
            new Request(`https://stella.test${pathname}`, {
              method,
              headers: { Accept: accept },
            }),
          ),
        ).toBe(true);
      }
    }
    expect(
      isServerRenderRequest(
        new Request(`https://stella.test${pathname}`, { method: "POST" }),
      ),
    ).toBe(false);
  }
  expect(
    isServerRenderRequest(
      new Request("https://stella.test/_serverFn/fixture?payload=1"),
    ),
  ).toBe(false);
  for (const publicKnowledge of [false, true]) {
    expect(
      isServerRenderRequest(
        new Request(
          `https://stella.test${publicToolDownloadPath("legal-research", { publicKnowledge })}`,
        ),
      ),
    ).toBe(false);
  }
});
