import { panic } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ok } from "node:assert/strict";
import * as v from "valibot";

import { createApiClient } from "@stll/api-client";
import {
  API_VALIDATION_ERROR_CODE,
  CONTACT_IMPORT_FIELDS,
  CONTACT_IMPORT_SCHEMA_VERSION,
  STELLA_API_VERSION_PREFIX,
} from "@stll/api-contract";
import { contactExport } from "@stll/api-contract/contact-export";
import { readContact } from "@stll/api-contract/read-contact";
import { escapeCSV } from "@stll/spreadsheet/csv";

import { contactSearchDocuments } from "@/api/db/schema";
import { contactsRoute } from "@/api/handlers/contacts/routes";
import { createHttpApp } from "@/api/http/app";
import { mount } from "@/api/http/route";
import { toSafeId } from "@/api/lib/branded-types";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  browserResponseContract,
  type PilotRoutes,
} from "@/api/tests/helpers/browser-operations";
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
  createHttpApp({
    routes: mount([contactsRoute], { prefix: STELLA_API_VERSION_PREFIX }),
    middleware: [errorBoundary],
  }),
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

test("a contact created under a replay key is searchable without the drain and exports in both formats", async () => {
  const { browser } = await createHumanSession({
    email: `contact-search-${Bun.randomUUIDv7()}@stella.dev`,
    orgName: "Contact search",
    orgSlugPrefix: "contact-search",
  });
  const response = await server.fetch(
    new Request(`http://localhost${STELLA_API_VERSION_PREFIX}/contacts`, {
      method: "PUT",
      signal: AbortSignal.timeout(10_000),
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

  const { contacts } = createApiClient<PilotRoutes>(server.url.origin, {
    responseContract: browserResponseContract,
    headers: { cookie: browser.cookieHeader() },
    fetch: { signal: AbortSignal.timeout(10_000) },
  }).v1;
  const found = await contacts({ contactId: id }).get();
  expect(found.status).toBe(200);
  expect(found.headers.get("content-type")).toContain("application/json");
  expect(found.data?.id).toBe(toSafeId<"contact">(id));
  expect(found.data?.displayName).toBe("Edda Vintner");
  expect(found.data?.createdAt).toBeString();
  expect(found.response.bodyUsed).toBe(true);
  ok(found.data);
  const contract = browserResponseContract({
    method: readContact.method,
    routeTemplate: readContact.path,
    query: new URLSearchParams(),
    status: 200,
  });
  ok(contract.type === "allowed");
  for (const createdAt of [null, new Date(found.data.createdAt), "yesterday"]) {
    expect(
      contract.validate({ ...found.data, createdAt }, "application/json"),
    ).toBe(false);
  }

  const invalid = await server.fetch(
    new Request(`http://localhost${contactExport.path}?format=xml`, {
      headers: { cookie: browser.cookieHeader() },
      signal: AbortSignal.timeout(10_000),
    }),
  );
  expect(invalid.status).toBe(422);
  expect(await invalid.json()).toMatchObject({
    code: API_VALIDATION_ERROR_CODE,
    issues: [{ field: "format" }],
  });

  const json = await contacts.export.get({ query: { format: "json" } });
  expect(json.status).toBe(200);
  expect(json.headers.get("content-type")).toBe("application/json");
  expect(json.headers.get("content-disposition")).toContain(
    "contacts-export.json",
  );
  expect(json.response.bodyUsed).toBe(true);
  ok(
    json.data && typeof json.data !== "string",
    "Expected a contact directory",
  );
  expect(json.data).toMatchObject({
    version: CONTACT_IMPORT_SCHEMA_VERSION,
    contacts: [{ type: "person", display_name: "Edda Vintner" }],
  });

  const csv = [
    CONTACT_IMPORT_FIELDS.join(","),
    ...json.data.contacts.map((contact) =>
      CONTACT_IMPORT_FIELDS.map((field) => escapeCSV(contact[field])).join(","),
    ),
  ].join("\n");
  for (const result of [
    await contacts.export.get(),
    await contacts.export.get({ query: { format: "csv" } }),
  ]) {
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(result.headers.get("content-disposition")).toContain(
      "contacts-export.csv",
    );
    expect(result.data).toBe(csv);
    expect(result.response.bodyUsed).toBe(true);
  }

  const missing = await contacts({ contactId: Bun.randomUUIDv7() }).get();
  expect(missing.status).toBe(404);
  expect(missing.data).toBeNull();
  expect(missing.error?.value).toMatchObject({ message: "Contact not found" });
});
