import type { FullConfig } from "@playwright/test";
import { panic } from "better-result";
import { readdir } from "node:fs/promises";
import path from "node:path";

import { isTypefaceRules, TYPEFACE_RULES_ENV } from "./typefaces-at-hand";

const PAGES_DIRECTORY = path.resolve(import.meta.dirname, "../../src/mainview");

/** The import targets of a module the dev server has compiled, and the scripts
 *  of a page. The server writes each as an absolute path. */
const REQUESTED = /(?:from\s*|import\s*\(?\s*|src=)["'](\/[^"']+)["']/gu;

/** The stylesheets of a page. The server leaves their address as written and
 *  compiles them as `?direct`, apart from the same file imported by a script. */
const STYLESHEET = /<link\s[^>]*href="([^"]+\.css)"/gu;

const SERVER_ANSWER_MS = 120_000;
const REQUESTS_AT_ONCE = 8;
const MOST_ROUNDS = 5;

/** Asks for the pages and everything they can load. */
const requestEverything = async (origin: string, pages: readonly string[]) => {
  const asked = new Set(pages);
  const refused: string[] = [];
  const waiting = [...asked];
  const ask = (target: string | undefined) => {
    if (target !== undefined && !asked.has(target)) {
      asked.add(target);
      waiting.push(target);
    }
  };
  const request = async (address: string) => {
    const response = await fetch(new URL(address, origin), {
      headers: { accept: address.endsWith(".html") ? "text/html" : "*/*" },
      signal: AbortSignal.timeout(SERVER_ANSWER_MS),
    });
    const body = await response.text();
    if (!response.ok) {
      refused.push(address);
      return;
    }
    if (isTypefaceRules(address)) {
      process.env[TYPEFACE_RULES_ENV] = body;
    }
    for (const [, written] of body.matchAll(REQUESTED)) {
      ask(written?.replaceAll("&amp;", "&"));
    }
    if (address.endsWith(".html")) {
      for (const [, written = ""] of body.matchAll(STYLESHEET)) {
        const { pathname } = new URL(written, new URL(address, origin));
        ask(`${pathname}?direct`);
      }
    }
  };
  while (waiting.length > 0) {
    await Promise.all(waiting.splice(0, REQUESTS_AT_ONCE).map(request));
  }
  return { asked, refused };
};

/**
 * The dev server compiles a module on the first request for it, and answers
 * nothing else meanwhile. A window opened beside another's first compile would
 * wait seconds for files the shipped app has at hand, longer than its own
 * limits allow. So every window's code is compiled before the first test.
 */
const globalSetup = async (config: FullConfig) => {
  const origin =
    config.webServer?.url ?? panic("The desktop suite starts its own server");
  const pages = (await readdir(PAGES_DIRECTORY))
    .filter((file) => file.endsWith(".html"))
    .map((file) => `/${file}`);
  // A package met for the first time makes the server bundle its packages
  // anew, under new addresses, and refuse the old ones: done once a round
  // meets neither a new address nor a refusal.
  let before = new Set<string>();
  let refused: string[] = [];
  for (let round = 0; round < MOST_ROUNDS; round++) {
    const answer = await requestEverything(origin, pages);
    if (answer.refused.length === 0 && answer.asked.isSubsetOf(before)) {
      return;
    }
    before = answer.asked;
    ({ refused } = answer);
  }
  if (refused.length > 0) {
    panic(
      `The desktop dev server is not ready; it refuses: ${refused.join(", ")}`,
    );
  }
};

export default globalSetup;
