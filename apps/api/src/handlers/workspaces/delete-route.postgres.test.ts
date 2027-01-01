/**
 * The route as a client reaches it. Installed apps send the deletion without
 * a body, and most of them without a content type.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { apiPipeline } from "@/api/api-pipeline";
import { rootDb } from "@/api/db/root";
import {
  entities,
  unsavedDocumentCopies,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { workspacesRoute } from "@/api/handlers/workspaces/routes";
import { createHttpApp } from "@/api/http/app";
import { getAuth } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { sendServedRequest } from "@/api/tests/helpers/served-request";
import type { OneWriteRequest } from "@/api/tests/helpers/served-request";

// timeout: real email-code sign-ins and matter deletions use migrated Postgres.
setDefaultTimeout(120_000);

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const app = createHttpApp({
  routes: workspacesRoute,
  middleware: apiPipeline,
});
const organizationIds = new Set<string>();

afterAll(async () => {
  await deleteOrganizationsForTest(rootDb, [...organizationIds]);
});

const refusalSchema = v.object({
  code: v.string(),
  message: v.string(),
  hint: v.string(),
  endingText: v.object({
    confirmation: v.pipe(v.string(), v.minLength(1)),
  }),
});

type RequestForm = Pick<OneWriteRequest, "framing" | "headers">;

/** Written to the socket as named: `fetch` always adds a length of its own. */
const NO_BODY = {
  "no length and no content type": { framing: "none" },
  "a length of zero and no content type": { framing: "content-length" },
  "a length of zero and a JSON content type": {
    framing: "content-length",
    headers: { "content-type": "application/json" },
  },
} as const satisfies Record<string, RequestForm>;

const prepare = async () => {
  const person = await signInHuman(
    `delete-matter-${Bun.randomUUIDv7()}@stella.dev`,
  );
  const organization = await getAuth().api.createOrganization({
    body: { name: "Linden Chambers", slug: `delete-${Bun.randomUUIDv7()}` },
    headers: person.headers(),
  });
  organizationIds.add(organization.id);
  await person.setActiveOrganization(organization.id);

  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  await rootDb.insert(workspaces).values({
    id: workspaceId,
    organizationId: brandPersistedOrganizationId(organization.id),
    name: "Harbour lease",
    reference: workspaceId,
  });
  await rootDb
    .insert(workspaceMembers)
    .values({ workspaceId, userId: person.userId });
  await rootDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Lease.docx",
  });

  const send = async ({ headers, ...form }: RequestForm, body = "") =>
    await sendServedRequest(app, {
      ...form,
      method: "DELETE",
      path: `/workspaces/${workspaceId}`,
      headers: { cookie: person.cookieHeader(), ...headers },
      body,
    });

  return { entityId, send, userId: person.userId, workspaceId };
};

type CopyOwner = {
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

const keepUnsavedCopy = async ({
  entityId,
  userId,
  workspaceId,
}: CopyOwner) => {
  await rootDb.insert(unsavedDocumentCopies).values({
    id: createSafeId<"unsavedDocumentCopy">(),
    workspaceId,
    entityId,
    sessionId: createSafeId<"desktopEditSession">(),
    propertyId: createSafeId<"property">(),
    createdBy: userId,
    fileName: "Lease.docx",
    revision: 1,
    format: "docx",
    fileId: createSafeId<"userFile">(),
    sizeBytes: 8,
    sha256Hex: "c".repeat(64),
  });
};

const contentsOf = async (workspaceId: SafeId<"workspace">) => ({
  matters: await rootDb.$count(workspaces, eq(workspaces.id, workspaceId)),
  documents: await rootDb.$count(
    entities,
    eq(entities.workspaceId, workspaceId),
  ),
  copies: await rootDb.$count(
    unsavedDocumentCopies,
    eq(unsavedDocumentCopies.workspaceId, workspaceId),
  ),
});

describe.skipIf(!enabled)(
  "deleting a matter without a body (PostgreSQL)",
  () => {
    test.each(Object.entries(NO_BODY))(
      "%s: a matter without unpublished text is deleted",
      async (_name, form) => {
        const { send, workspaceId } = await prepare();

        const response = await send(form);

        expect(response.status).toBe(200);
        expect(await contentsOf(workspaceId)).toEqual({
          matters: 0,
          documents: 0,
          copies: 0,
        });
      },
    );

    test.each(Object.entries(NO_BODY))(
      "%s: unpublished text is asked about and nothing is deleted",
      async (_name, form) => {
        const matter = await prepare();
        await keepUnsavedCopy(matter);

        const response = await matter.send(form);

        expect(response.status).toBe(409);
        const refusal = v.parse(refusalSchema, JSON.parse(response.body));
        expect(refusal.code).toBe("unsaved_text_would_end");
        expect(refusal.message).toEndWith(
          "Everything in this matter will be deleted for good, unpublished changes included. This cannot be undone.",
        );
        expect(await contentsOf(matter.workspaceId)).toEqual({
          matters: 1,
          documents: 1,
          copies: 1,
        });

        const confirmed = await matter.send(
          { headers: { "content-type": "application/json" } },
          JSON.stringify({
            confirmedUnsavedText: refusal.endingText.confirmation,
          }),
        );

        expect(confirmed.status).toBe(200);
        expect((await contentsOf(matter.workspaceId)).matters).toBe(0);
      },
    );
  },
);
