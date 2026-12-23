/**
 * "Check citations while I write" (`user.check_citations_while_writing`),
 * saved through the account update the web client posts and read back from the
 * session a reload or another device opens.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { user } from "@/api/db/auth-schema";
import { getAuth } from "@/api/lib/auth";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: Boot the shared PGlite engine and complete schema before assertions.
setDefaultTimeout(120_000);

let database: TestDatabase;
beforeAll(async () => {
  database = await initAgentAuthTestDb();
});
afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const newMember = async () =>
  await signInHuman(`citations-${Bun.randomUUIDv7()}@stella.dev`);

/** What the session says, read past the browser's own copy of it. */
const readAfterReload = async (browser: HumanBrowser) =>
  (
    await getAuth().api.getSession({
      headers: browser.headers(),
      query: { disableCookieCache: true },
    })
  )?.user.checkCitationsWhileWriting;

const stored = async (...browsers: HumanBrowser[]) =>
  new Map(
    (
      await database
        .select({ id: user.id, on: user.checkCitationsWhileWriting })
        .from(user)
        .where(
          inArray(
            user.id,
            browsers.map(({ userId }) => userId),
          ),
        )
    ).map(({ id, on }) => [id, on]),
  );

test("the choice is on for a new account and holds after a reload and on another device", async () => {
  const browser = await newMember();
  const neighbor = await newMember();
  expect(await readAfterReload(browser)).toBe(true);

  for (const on of [false, true, false]) {
    await getAuth().api.updateUser({
      headers: browser.headers(),
      body: { checkCitationsWhileWriting: on },
    });
    expect(await readAfterReload(browser)).toBe(on);
    expect(await stored(browser, neighbor)).toEqual(
      new Map([
        [browser.userId, on],
        [neighbor.userId, true],
      ]),
    );
  }

  const otherDevice = await signInHuman(browser.email);
  expect(otherDevice.userId).toBe(browser.userId);
  expect(await readAfterReload(otherDevice)).toBe(false);
});

test("the save renews the session copy the browser's tabs share", async () => {
  const browser = await newMember();
  const readFromCopy = async (headers: Headers) =>
    (await getAuth().api.getSession({ headers }))?.user
      .checkCitationsWhileWriting;

  const saved = await getAuth().api.updateUser({
    headers: browser.headers(),
    body: { checkCitationsWhileWriting: false },
    asResponse: true,
  });

  // The copy from before the save still answers with the old choice.
  expect(await readFromCopy(browser.headers())).toBe(true);
  // As a browser keeps them: of two cookies with one name, the last.
  const jar = new Map(
    saved.headers.getSetCookie().map((cookie) => {
      const [pair = ""] = cookie.split(";");
      return [pair.slice(0, pair.indexOf("=")), pair];
    }),
  );
  const renewed = [...jar.values()].join("; ");
  expect(await readFromCopy(new Headers({ cookie: renewed }))).toBe(false);
});

test("a value that is not true or false is refused", async () => {
  const before = getAuth().options.databaseHooks.user.update.before;
  for (const checkCitationsWhileWriting of ["false", "", 0, 1, null]) {
    expect(
      await rejectionOf(before({ checkCitationsWhileWriting }, null)),
    ).toMatchObject({
      status: "BAD_REQUEST",
      body: { message: "Check citations while I write must be true or false" },
    });
  }
});
