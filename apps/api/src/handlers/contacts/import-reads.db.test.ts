import { afterAll, beforeAll, expect, test } from "bun:test";

import { CONTACT_IMPORT_SCHEMA_VERSION } from "@stll/api-contract";

import { contactsRoute } from "@/api/handlers/contacts/routes";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { unique } from "@/api/tests/helpers/sso-identity-provider";

const CSV = "Name,Note\nRadmila Chvojínská,first\n";
const MAPPING = {
  version: CONTACT_IMPORT_SCHEMA_VERSION,
  defaultType: "person",
  generateDisplayName: false,
  taxIdScheme: "none",
  columns: [
    { sourceIndex: 0, targetField: "display_name" },
    { sourceIndex: 1, targetField: "ignore" },
  ],
};

// timeout: create the in-process authentication database and run migrations.
beforeAll(
  async () => {
    await initAgentAuthTestDb();
  },
  { timeout: 120_000 },
);
afterAll(async () => await releaseAgentAuthTestDb());

const upload = (fields: Record<string, string> = {}) => {
  const body = new FormData();
  body.set("file", new File([CSV], "contacts.csv", { type: "text/csv" }));
  for (const [name, value] of Object.entries(fields)) {
    body.set(name, value);
  }
  return body;
};

// Each declares a read, so the test database refuses any write it makes.
// timeout: sign in through the real authentication and organization routes.
test("checking a contact import before it is saved only reads", async () => {
  const { browser } = await createHumanSession({
    email: `import-${unique()}@example.test`,
    orgName: `Import ${unique()}`,
    orgSlugPrefix: "contact-import",
  });
  await using server = serveRoutesForTest(contactsRoute);
  const post = async (step: string, body: FormData | string) => {
    const headers = new Headers(browser.headers());
    if (typeof body === "string") {
      headers.set("content-type", "application/json");
    }
    const response = await server.fetch(
      new Request(`http://localhost/contacts/import/${step}`, {
        method: "POST",
        headers,
        body,
      }),
    );
    expect(response.status, step).toBe(200);
    const answer: unknown = await response.json();
    return answer;
  };

  expect(await post("inspect", upload())).toMatchObject({
    columns: [{ name: "Name" }, { name: "Note" }],
  });
  expect(
    await post("preview", upload({ mapping: JSON.stringify(MAPPING) })),
  ).toMatchObject({
    errorCount: 0,
    validCount: 1,
    rows: [{ contact: { displayName: "Radmila Chvojínská" } }],
  });
  expect(
    await post(
      "validate",
      JSON.stringify({
        taxIdScheme: "none",
        rows: [{ type: "person", displayName: "Radmila Chvojínská" }],
        rowNumbers: [2],
      }),
    ),
  ).toMatchObject({ errorCount: 0, validCount: 1 });
}, 120_000);
