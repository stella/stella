import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { entityVersions } from "@/api/db/schema";
import { entitiesRoute } from "@/api/handlers/entities/routes";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { createMatterWithMember } from "@/api/tests/helpers/matter-with-member";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { seedFileProperty } from "@/api/tests/read-scaling/hidden-text";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  docxOf,
  seedVersionChangesScaling,
  seedVersionedDocument,
  versionChangesScalingScenarios,
} from "@/api/tests/read-scaling/version-changes";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-in, membership routes and PGlite run in-process.
setDefaultTimeout(120_000);
let db: TestDatabase;
let storage: FakeS3;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
  storage = startFakeS3();
});
afterAll(async () => {
  storage.stop();
  await releaseAgentAuthTestDb();
});

const matterOf = async () => {
  const { organizationId, ...people } = await createMatterWithMember(db);
  return {
    ...people,
    organizationId: brandPersistedOrganizationId(organizationId),
  };
};
type Matter = Awaited<ReturnType<typeof matterOf>>;
type Target = {
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
};

const contract = async (price: string) =>
  await docxOf(
    "1. Cena",
    `Cena je ${price} Kč.`,
    "2. Doba",
    "Smlouva trvá rok.",
  );

const WORD =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const withFootnote = async (docx: Uint8Array, notesXml: string) => {
  const zip = await ZipArchive.read(docx);
  zip.set("word/footnotes.xml", notesXml);
  return await zip.generate({ compression: "store" });
};
const footnote = (text: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes ${WORD}>` +
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  `<w:footnote w:id="1"><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:footnote></w:footnotes>`;

const seed = async (
  matter: Matter,
  versions: Parameters<typeof seedVersionedDocument>[1]["versions"],
) => {
  const { entityId, versions: seeded } = await seedVersionedDocument(db, {
    organizationId: matter.organizationId,
    workspaceId: matter.workspaceId,
    storage,
    versions,
  });
  return (version: number, file = 0): Target => {
    const found = seeded.at(version - 1);
    const fieldId = found?.fieldIds.at(file);
    return found === undefined || fieldId === undefined
      ? panic("No such version or file was seeded")
      : { entityId, versionId: found.versionId, fieldId };
  };
};

const ENDPOINTS = [
  ["diff", (fieldId: string) => `diff?fieldId=${fieldId}`],
  ["section", (fieldId: string) => `changes/1?fieldId=${fieldId}`],
  ["search", (fieldId: string) => `changes?fieldId=${fieldId}&query=cena`],
] as const;

const reader = (matter: { workspaceId: string }, actor: HumanBrowser) => {
  const api = serveRoutesForTest([...entitiesRoute]);
  return async ({ entityId, versionId }: Target, path: string) => {
    const response = await api.fetch(
      `http://localhost/entities/${matter.workspaceId}/entity/${entityId}/versions/${versionId}/${path}`,
      { headers: actor.headers() },
    );
    const body: unknown = await response.json();
    return { status: response.status, body };
  };
};

describe.each(ENDPOINTS)("%s of a version", (_, pathOf) => {
  test("is read on the matter, and nowhere else", async () => {
    const matter = await matterOf();
    const other = await matterOf();
    const propertyId = await seedFileProperty(db, matter);
    const target = await seed(matter, [
      [{ propertyId, bytes: await contract("100") }],
      [{ propertyId, bytes: await contract("200") }],
    ]);
    const version = target(2);
    const path = pathOf(version.fieldId);
    const read = reader(matter, matter.member);

    const answer = await read(version, path);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(JSON.stringify(answer.body)).toContain("200");

    // Somebody of another organization, through the matter and through theirs.
    const refusals = [
      await reader(matter, other.member)(version, path),
      await reader(other, other.member)(version, path),
      // The file of another version of the document.
      await read(version, pathOf(target(1).fieldId)),
    ];
    await db
      .update(entityVersions)
      .set({ deletedAt: sql`now()` })
      .where(eq(entityVersions.id, version.versionId));
    refusals.push(await read(version, path));
    for (const { body, status } of refusals) {
      expect(status).toBe(404);
      expect(JSON.stringify(body)).not.toContain("Cena");
    }
  });

  test("is refused where the version before holds no DOCX", async () => {
    const matter = await matterOf();
    const propertyId = await seedFileProperty(db, matter);
    const target = await seed(matter, [
      [{ propertyId, mimeType: PDF_MIME_TYPE }],
      [{ propertyId, bytes: await contract("200") }],
    ]);
    expect(
      await reader(matter, matter.member)(target(2), pathOf(target(2).fieldId)),
    ).toMatchObject({
      status: 400,
      body: { code: "version_predecessor_not_docx" },
    });
  });

  test("compares the files of one property", async () => {
    const matter = await matterOf();
    const main = await seedFileProperty(db, matter);
    const annex = await seedFileProperty(db, matter);
    const same = await contract("100");
    const files = (bytes: Uint8Array) => [
      { propertyId: main, bytes },
      { propertyId: annex, bytes: same },
    ];
    const target = await seed(matter, [
      files(same),
      files(await contract("200")),
    ]);
    const read = reader(matter, matter.member);
    const contractAnswer = await read(
      target(2, 0),
      pathOf(target(2, 0).fieldId),
    );
    const annexAnswer = await read(target(2, 1), pathOf(target(2, 1).fieldId));
    expect(JSON.stringify(contractAnswer.body)).toContain("200");
    expect(JSON.stringify(annexAnswer.body)).not.toContain("200");
  });
});

test("a section the version does not have is not found", async () => {
  const matter = await matterOf();
  const propertyId = await seedFileProperty(db, matter);
  const target = await seed(matter, [
    [{ propertyId, bytes: await contract("100") }],
    [{ propertyId, bytes: await contract("200") }],
  ]);
  const { fieldId } = target(2);
  const read = reader(matter, matter.member);
  expect(await read(target(2), `changes/99?fieldId=${fieldId}`)).toMatchObject({
    status: 404,
    body: { code: "version_change_section_not_found" },
  });
  for (const query of ["", "%20%20", "a".repeat(201)]) {
    const { status } = await read(
      target(2),
      `changes?fieldId=${fieldId}&query=${query}`,
    );
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  }
  expect((await read(target(2), "diff")).status).toBeLessThan(500);
  expect((await read(target(2), "diff")).status).toBeGreaterThanOrEqual(400);
});

test("a changed footnote is told, and one that cannot be read is too", async () => {
  const matter = await matterOf();
  const propertyId = await seedFileProperty(db, matter);
  const body = await contract("100");
  const target = await seed(matter, [
    [
      {
        propertyId,
        bytes: await withFootnote(body, footnote("Strop 100 Kč.")),
      },
    ],
    [
      {
        propertyId,
        bytes: await withFootnote(body, footnote("Strop 900 Kč.")),
      },
    ],
    [{ propertyId, bytes: await withFootnote(body, "<w:footnotes><broken") }],
  ]);
  const read = reader(matter, matter.member);
  const diffOf = async (version: number) =>
    await read(target(version), `diff?fieldId=${target(version).fieldId}`);
  expect(await diffOf(2)).toMatchObject({
    status: 200,
    body: {
      changes: {
        sections: [{ area: "notes", heading: null, kind: "figure", edits: 1 }],
      },
    },
  });
  expect(await diffOf(3)).toMatchObject({
    status: 200,
    body: {
      changes: {
        sections: [{ area: "notes", heading: null, edits: 0, excerpt: [] }],
      },
    },
  });
});

test.each(versionChangesScalingScenarios)(
  "$name costs the same however long the history and the matter",
  async (scenario) => {
    const measureAt = async (size: number) => {
      const { owner, organizationId, workspaceId } = await matterOf();
      return await scenario.measure(
        await seedVersionChangesScaling(db, {
          organizationId,
          size,
          storage,
          userId: owner.userId,
          workspaceId,
        }),
      );
    };
    const small = await measureAt(10);
    const large = await measureAt(200);
    expect(small.rows).toBe(1);
    expect(large.rows).toBe(1);
    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 12, maxTransactionRoundTrips: 6 },
      }),
    ).toEqual([]);
  },
);
