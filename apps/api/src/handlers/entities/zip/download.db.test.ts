import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex } from "@stll/sha256/bun";

import { entities, entityVersions, fields, properties } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { entitiesRoute } from "@/api/handlers/entities/routes";
import { workspacesRoute } from "@/api/handlers/workspaces/routes";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { createMatterWithMember } from "@/api/tests/helpers/matter-with-member";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-in, membership routes and PGlite run in-process.
setDefaultTimeout(120_000);
let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

test("folder downloads follow current matter membership on each request", async () => {
  const { owner, member, organizationId, workspaceId } =
    await createMatterWithMember(db);
  const folderId = createSafeId<"entity">();
  const nestedId = createSafeId<"entity">();
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const fileId = createSafeId<"userFile">();
  const fileName = "Schedule.pdf";
  const bytes = new TextEncoder().encode("Schedule A");
  const key = createFileKey({
    organizationId: brandPersistedOrganizationId(organizationId),
    workspaceId,
    fileId,
    mimeType: PDF_MIME_TYPE,
  });
  await db.insert(entities).values([
    { id: folderId, workspaceId, kind: "folder", name: "Documents" },
    {
      id: nestedId,
      workspaceId,
      kind: "folder",
      name: "Annexes",
      parentId: folderId,
    },
    {
      id: entityId,
      workspaceId,
      kind: "document",
      name: fileName,
      parentId: nestedId,
    },
    {
      id: createSafeId<"entity">(),
      workspaceId,
      kind: "folder",
      name: `${fileName}.`,
      parentId: nestedId,
    },
  ]);
  await db
    .insert(entityVersions)
    .values({ id: entityVersionId, entityId, workspaceId });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  await db.insert(fields).values({
    id: createSafeId<"field">(),
    workspaceId,
    propertyId,
    entityVersionId,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName,
      mimeType: PDF_MIME_TYPE,
      sizeBytes: bytes.length,
      encrypted: false,
      sha256Hex: sha256Hex(bytes),
      pdfFileId: null,
    },
  });
  const store = startFakeS3();
  try {
    store.put(envBase.S3_BUCKET, key, bytes, PDF_MIME_TYPE);
    await using api = serveRoutesForTest([
      ...entitiesRoute,
      ...workspacesRoute,
    ]);
    const download = async (actor: HumanBrowser) =>
      await api.fetch(
        `http://localhost/entities/${workspaceId}/zip/${folderId}`,
        { headers: actor.headers() },
      );
    const checkArchive = async (actor: HumanBrowser) => {
      const response = await download(actor);
      expect(response.status).toBe(200);
      const zip = await ZipArchive.read(await response.arrayBuffer());
      // The folder beside it takes the plain name.
      const path = "Documents/Annexes/Schedule (2).pdf";
      expect(zip.paths()).toEqual([path]);
      expect(await zip.entry(path)?.text()).toBe("Schedule A");
    };
    await checkArchive(member);
    expect(store.requests.map((request) => request.key)).toEqual([key]);
    const removal = await api.fetch(
      `http://localhost/workspaces/${workspaceId}/members/${member.userId}`,
      {
        method: "DELETE",
        headers: owner.headers(),
      },
    );
    expect(removal.status, await removal.text()).toBe(200);
    const retry = await download(member);
    expect(retry.status).toBe(404);
    expect(retry.headers.has("content-disposition")).toBe(false);
    const message = await retry.text();
    expect(message).not.toContain(fileName);
    expect(message).not.toContain("Annexes");
    expect(store.requests.map((request) => request.key)).toEqual([key]);
    await checkArchive(owner);
    expect(store.requests.map((request) => request.key)).toEqual([key, key]);
  } finally {
    store.stop();
  }
});
