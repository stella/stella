import { panic } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { contactSearchDocuments } from "@/api/db/schema";
import { contactsRoute } from "@/api/handlers/contacts/routes";
import { createHttpApp } from "@/api/http/app";
import { toSafeId } from "@/api/lib/branded-types";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: signing in and booting the auth database exceed the default budget.
setDefaultTimeout(120_000);
let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
const server = serveForTest(
  createHttpApp({ routes: [...contactsRoute], middleware: [errorBoundary] }),
);
afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

// Each read yields to the detached flush, which needs only a few statements
// on the same database; this bound leaves it far more turns than that.
const SEARCH_READ_ATTEMPTS = 2000;

/**
 * The contact's search document, once its creation's own flush has written
 * it. No drain runs in this test, so only that flush can.
 */
const searchDocumentTitle = async (contactId: string) => {
  for (let attempt = 0; attempt < SEARCH_READ_ATTEMPTS; attempt += 1) {
    // db-await-in-loop: bounded wait for the detached post-commit flush.
    const row = (
      await db
        .select({ title: contactSearchDocuments.title })
        .from(contactSearchDocuments)
        .where(
          eq(contactSearchDocuments.contactId, toSafeId<"contact">(contactId)),
        )
    ).at(0);
    if (row !== undefined) {
      return row.title;
    }
  }
  return panic(`Contact ${contactId} never reached search`);
};

test("a contact created under a replay key is searchable without the drain", async () => {
  const { browser } = await createHumanSession({
    email: `contact-search-${Bun.randomUUIDv7()}@stella.dev`,
    orgName: "Contact search",
    orgSlugPrefix: "contact-search",
  });
  const response = await server.fetch(
    new Request("http://localhost/contacts", {
      method: "PUT",
      headers: {
        cookie: browser.cookieHeader(),
        "content-type": "application/json",
        "Idempotency-Key": Bun.randomUUIDv7(),
      },
      body: JSON.stringify({ type: "person", displayName: "Edda Vintner" }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { id } = v.parse(v.object({ id: v.string() }), await response.json());

  expect(await searchDocumentTitle(id)).toBe("Edda Vintner");
});
