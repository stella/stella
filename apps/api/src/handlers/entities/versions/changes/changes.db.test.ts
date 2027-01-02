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
  previousVersionId: SafeId<"entityVersion">;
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
      : {
          entityId,
          versionId: found.versionId,
          fieldId,
          // The first version has none, so it names itself.
          previousVersionId: (seeded[version - 2] ?? found).versionId,
        };
  };
};

type Compared = Pick<Target, "fieldId" | "previousVersionId">;

const queryOf = ({ fieldId, previousVersionId }: Compared) =>
  `fieldId=${fieldId}&previousVersionId=${previousVersionId}`;

const ENDPOINTS = [
  ["diff", (of: Compared) => `diff?${queryOf(of)}`],
  ["section", (of: Compared) => `changes/1?${queryOf(of)}`],
  ["search", (of: Compared) => `changes?${queryOf(of)}&query=cena`],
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
    const path = pathOf(version);
    const read = reader(matter, matter.member);

    const answer = await read(version, path);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(JSON.stringify(answer.body)).toContain("200");

    // Somebody of another organization, through the matter and through theirs.
    const refusals = [
      await reader(matter, other.member)(version, path),
      await reader(other, other.member)(version, path),
      // The file of another version of the document.
      await read(version, pathOf({ ...version, fieldId: target(1).fieldId })),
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
      await reader(matter, matter.member)(target(2), pathOf(target(2))),
    ).toMatchObject({
      status: 400,
      body: { code: "version_predecessor_not_docx" },
    });
  });

  test("is refused once another version is the one before", async () => {
    const matter = await matterOf();
    const propertyId = await seedFileProperty(db, matter);
    const target = await seed(matter, [
      [{ propertyId, bytes: await contract("100") }],
      [{ propertyId, bytes: await contract("200") }],
      [{ propertyId, bytes: await contract("300") }],
    ]);
    const read = reader(matter, matter.member);
    const asked = target(3);
    expect((await read(asked, pathOf(asked))).status).toBe(200);
    await db
      .update(entityVersions)
      .set({ deletedAt: sql`now()` })
      .where(eq(entityVersions.id, target(2).versionId));
    const refused = await read(asked, pathOf(asked));
    expect(refused).toMatchObject({
      status: 409,
      body: { code: "version_predecessor_changed" },
    });
    expect(
      (
        await read(
          asked,
          pathOf({ ...asked, previousVersionId: target(1).versionId }),
        )
      ).status,
    ).toBe(200);
    // The first version has none before it.
    expect((await read(target(1), pathOf(target(1)))).status).toBe(409);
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
    const contractAnswer = await read(target(2, 0), pathOf(target(2, 0)));
    const annexAnswer = await read(target(2, 1), pathOf(target(2, 1)));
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
  const query = queryOf(target(2));
  const read = reader(matter, matter.member);
  expect(await read(target(2), `changes/99?${query}`)).toMatchObject({
    status: 404,
    body: { code: "version_change_section_not_found" },
  });
  for (const words of ["", "%20%20", "a".repeat(201)]) {
    const { status } = await read(target(2), `changes?${query}&query=${words}`);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  }
  expect((await read(target(2), "diff")).status).toBeLessThan(500);
  expect((await read(target(2), "diff")).status).toBeGreaterThanOrEqual(400);
});

test("a summary names its file, and is refused like a comparison", async () => {
  const matter = await matterOf();
  const main = await seedFileProperty(db, matter);
  const annex = await seedFileProperty(db, matter);
  const same = await contract("100");
  const target = await seed(matter, [
    [
      { propertyId: main, bytes: same },
      { propertyId: annex, mimeType: PDF_MIME_TYPE },
    ],
    [
      { propertyId: main, bytes: same },
      { propertyId: annex, bytes: await contract("200") },
    ],
  ]);
  const api = serveRoutesForTest([...entitiesRoute]);
  const summaryOf = async (query: string) => {
    const { entityId, versionId } = target(2);
    const response = await api.fetch(
      `http://localhost/entities/${matter.workspaceId}/entity/${entityId}/versions/${versionId}/summarize${query}`,
      { method: "POST", headers: matter.member.headers() },
    );
    const body: unknown = await response.json();
    return { status: response.status, body };
  };
  // Nothing changed in the contract, so no model is asked.
  expect(await summaryOf(`?fieldId=${target(2, 0).fieldId}`)).toEqual({
    status: 200,
    body: { summary: null },
  });
  expect(await summaryOf(`?fieldId=${target(2, 1).fieldId}`)).toMatchObject({
    status: 400,
    body: { code: "version_predecessor_not_docx" },
  });
  expect(await summaryOf("")).toMatchObject({
    status: 400,
    body: { code: "version_file_required" },
  });
  expect(await summaryOf(`?fieldId=${target(1).fieldId}`)).toMatchObject({
    status: 404,
  });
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
    await read(target(version), `diff?${queryOf(target(version))}`);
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

const RELATIONSHIPS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** The same notes in a part of another name, which a relationship gives. */
const withNamedFootnotes = async (
  docx: Uint8Array,
  { part, notesXml, type }: { part: string; notesXml: string; type: string },
) => {
  const zip = await ZipArchive.read(docx);
  const contentTypes = await zip.entry("[Content_Types].xml")?.text();
  zip.set(
    "[Content_Types].xml",
    (contentTypes ?? "").replace(
      "</Types>",
      () =>
        `<Override PartName="/word/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>`,
    ),
  );
  zip.set(`word/${part}`, notesXml);
  zip.set(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="${type}" Target="${part}"/></Relationships>`,
  );
  return await zip.generate({ compression: "store" });
};

test.each([
  ["named by its relationship", `${RELATIONSHIPS}/footnotes`, 1],
  // The parser does not find this one, so the answer may not say "same".
  ["named behind an entity", `${RELATIONSHIPS}/foot&#110;otes`, 0],
])("a notes part %s is told", async (_, type, edits) => {
  const matter = await matterOf();
  const propertyId = await seedFileProperty(db, matter);
  const body = await contract("100");
  const versionOf = async (amount: string) => [
    {
      propertyId,
      bytes: await withNamedFootnotes(body, {
        part: "footnotes2.xml",
        notesXml: footnote(`Strop ${amount} Kč.`),
        type,
      }),
    },
  ];
  const target = await seed(matter, [
    await versionOf("100"),
    await versionOf("900"),
  ]);
  const answer = await reader(matter, matter.member)(
    target(2),
    `diff?${queryOf(target(2))}`,
  );
  expect(answer).toMatchObject({
    status: 200,
    body: { changes: { sections: [{ area: "notes", edits }] } },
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
