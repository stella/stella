import { type SQL, sql } from "drizzle-orm";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { toSafeId } from "@/api/lib/branded-types";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import type { GlobalSearchCallShape } from "./global-search-cases";
import { seedStepClock, withSeededTableMaintenance } from "./seeded-tables";

/**
 * One invented office that grows in one direction at a time, so a cost that
 * rises between two steps names what it grew with:
 *
 * 1. `base`: 200 matters and 10,000 documents every member may open;
 * 2. `hidden`: three times as many documents nobody here may open, in matters
 *    assigned to a colleague and in another organization;
 * 3. `matters`: 800 more open matters, still empty;
 * 4. `documents`: 90,000 more open documents.
 *
 * Matter 1 holds a tenth of the open documents; the others share the rest.
 * An external user is assigned to matter 1 and every second matter. The rare
 * word, the name and the file name are planted in `base` only, so their
 * answers stay the same while the office grows.
 */
export const GLOBAL_SEARCH_STEPS = [
  "base",
  "hidden",
  "matters",
  "documents",
] as const;
export type GlobalSearchStep = (typeof GLOBAL_SEARCH_STEPS)[number];

type StepSize = { matters: number; documents: number; chats: number };

const STEP_SIZES = {
  base: { matters: 200, documents: 10_000, chats: 200 },
  hidden: { matters: 800, documents: 30_000, chats: 600 },
  matters: { matters: 800, documents: 0, chats: 0 },
  documents: { matters: 0, documents: 90_000, chats: 0 },
} as const satisfies Record<GlobalSearchStep, StepSize>;

const CONTACTS = 300;
/** Rows per seed statement, inside the connection's statement timeout. */
const CHUNK_ROWS = 10_000;
/** The first chunk is small: it gives the foreign key checks statistics. */
const FIRST_CHUNK_ROWS = 500;
const RARE_ANSWERS = 10;
const FIXTURE_TIME = sql`TIMESTAMPTZ '2026-01-01 00:00:00+00'`;

const ORGANIZATION_ID = toSafeId<"organization">(
  "searchscoreorganization000000001",
);
const OTHER_ORGANIZATION_ID = toSafeId<"organization">(
  "searchscoreorganization000000002",
);
const COLLEAGUE_ID = toSafeId<"user">("searchscorecolleague000000000001");
const USER_IDS = {
  member: toSafeId<"user">("searchscoremember000000000000001"),
  owner: toSafeId<"user">("searchscoreowner0000000000000001"),
  external: toSafeId<"user">("searchscoreexternal0000000000001"),
} as const satisfies Record<GlobalSearchCallShape["role"], unknown>;

const ID_KINDS = {
  matter: "a001",
  document: "a002",
  version: "a003",
  property: "a004",
  field: "a005",
  contact: "a006",
  chat: "a007",
  matterMember: "a008",
  matterContact: "a009",
} as const;
type IdKind = keyof typeof ID_KINDS;

const idPrefix = (kind: IdKind, step: GlobalSearchStep) =>
  `0199000${String(GLOBAL_SEARCH_STEPS.indexOf(step))}-${ID_KINDS[kind]}-7000-8000-`;

const fixtureId = (kind: IdKind, step: GlobalSearchStep, n: number) =>
  `${idPrefix(kind, step)}${String(n).padStart(12, "0")}`;

const idSql = (kind: IdKind, step: GlobalSearchStep, n: SQL) =>
  sql`(${idPrefix(kind, step)}::text || lpad((${n})::text, 12, '0'))::uuid`;

/** `document:base:10` for the fixture id of the tenth document of `base`. */
export const globalSearchFixtureLabel = (id: string) => {
  for (const step of GLOBAL_SEARCH_STEPS) {
    for (const kind of ["matter", "document", "contact", "chat"] as const) {
      const prefix = idPrefix(kind, step);
      if (id.startsWith(prefix)) {
        return `${kind}:${step}:${String(Number.parseInt(id.slice(prefix.length), 10))}`;
      }
    }
  }
  return id;
};

/** What each kind of query types into the search box. */
export const GLOBAL_SEARCH_TEXT = {
  common: "smlouva",
  rare: "quokkovina",
  several: "smlouva soud",
  phrase: '"náhradní plnění"',
  name: "Hedvika Ostrolucká",
  fileName: "rozsudek 10.pdf",
  noHit: "zzqxkvbor",
  none: "",
} as const satisfies Record<GlobalSearchCallShape["query"], string>;

/** The tenth document of `base` holds every word a query looks for. */
const PLANTED = 10;

export const GLOBAL_SEARCH_FIXTURE = {
  organizationId: ORGANIZATION_ID,
  userIds: USER_IDS,
  bigMatterId: toSafeId<"workspace">(fixtureId("matter", "base", 1)),
  previewIds: {
    document: fixtureId("document", "base", PLANTED),
    matter: fixtureId("matter", "base", 1),
    contact: fixtureId("contact", "base", 1),
    chat: {
      member: fixtureId("chat", "base", 1),
      owner: fixtureId("chat", "base", 2),
      external: fixtureId("chat", "base", 3),
    },
  },
  updatedFrom: "2026-01-11T00:00:00.000Z",
  updatedTo: "2026-02-20T00:00:00.000Z",
} as const;

/** Labels the first page of a planted query has to hold. */
export const globalSearchAnswers = ({
  surface,
  query,
  result,
  filter,
}: GlobalSearchCallShape): string[] => {
  const listsDocuments = result === "any" || result === "document";
  const unfiltered = filter === "none" || filter === "matter";
  if (
    (surface !== "hits" && surface !== "inMatter") ||
    !listsDocuments ||
    !unfiltered
  ) {
    return [];
  }
  if (query === "fileName") {
    return [`document:base:${String(PLANTED)}`];
  }
  return query === "rare"
    ? Array.from(
        { length: RARE_ANSWERS },
        (_value, index) => `document:base:${String(index * 1000 + PLANTED)}`,
      )
    : [];
};

/** Whether a labelled result is one nobody in the office may open. */
export const isClosedGlobalSearchResult = (label: string) =>
  label.split(":").at(1) === "hidden";

const vector = (text: SQL) =>
  sql`to_tsvector('public.stella_unaccent', ${text})`;

const words = (n: SQL, planted: boolean) => sql`concat_ws(' ',
  CASE WHEN ${n} % 5 < 2 THEN 'smlouva o dílo' END,
  CASE WHEN ${n} % 5 = 0 THEN 'rozhodl soud' END,
  CASE WHEN ${n} % 50 = ${PLANTED} THEN 'náhradní plnění' END,
  CASE WHEN ${n} % 50 = 1 THEN 'plnění a náhradní termín' END,
  ${
    planted
      ? sql`CASE WHEN ${n} % 1000 = ${PLANTED} THEN 'quokkovina' END,
  CASE WHEN ${n} % 500 = ${PLANTED} THEN 'Hedvika Ostrolucká' END,`
      : sql``
  }
  (SELECT string_agg('slovo' || ((${n} * 31 + w * w * 17) % 4999), ' ')
   FROM generate_series(1, 60) w))`;

const seedPeople = async (database: GatedTestDb) => {
  await database.transaction(async (tx) => {
    for (const organizationId of [ORGANIZATION_ID, OTHER_ORGANIZATION_ID]) {
      // db-await-in-loop: two organizations, each before its access state.
      await tx.execute(sql`INSERT INTO organization (id, name, slug, created_at)
        VALUES (${organizationId}, 'Search office', ${organizationId}, ${FIXTURE_TIME})`);
      await recordNewOrganizationAccessState(tx, {
        organizationId,
        now: new Date("2026-01-01T00:00:00.000Z"),
      });
    }
    const people = [
      ...Object.entries(USER_IDS).map(([role, id]) => ({ role, id })),
      { role: "member", id: COLLEAGUE_ID },
    ];
    for (const { role, id } of people) {
      // db-await-in-loop: four people, each a user before a member.
      await tx.execute(sql`INSERT INTO "user" (id, name, email)
        VALUES (${id}, ${`Person ${id}`}, ${`${id}@example.test`})`);
      await tx.execute(sql`INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES (${`m${id.slice(1)}`}, ${ORGANIZATION_ID}, ${id}, ${role}, ${FIXTURE_TIME})`);
    }
    await tx.execute(sql`INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('othersearchscorecolleague0000001', ${OTHER_ORGANIZATION_ID}, ${COLLEAGUE_ID}, 'member', ${FIXTURE_TIME})`);
  });
};

const seedMatters = async (database: GatedTestDb, step: GlobalSearchStep) => {
  const count = STEP_SIZES[step].matters;
  const n = sql`n`;
  const id = idSql("matter", step, n);
  const hidden = step === "hidden";
  // Half of the closed matters belong to another organization.
  const organizationId = hidden
    ? sql`CASE WHEN n % 2 = 0 THEN ${OTHER_ORGANIZATION_ID} ELSE ${ORGANIZATION_ID} END`
    : sql`${ORGANIZATION_ID}`;
  const series = sql`FROM generate_series(1, ${count}::integer) series(n)`;
  await database.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO workspaces
      (id, organization_id, name, reference, visibility, last_activity_at, created_at)
      SELECT ${id}, ${organizationId}, 'Matter ' || n, ${step}::text || '-' || n,
        ${MATTER_VISIBILITY.allMembers}, ${FIXTURE_TIME}, ${FIXTURE_TIME} ${series}`);
    await tx.execute(sql`INSERT INTO workspace_members (id, workspace_id, user_id)
      SELECT ${idSql("matterMember", step, n)}, ${id},
        ${hidden ? COLLEAGUE_ID : USER_IDS.external} ${series}
      ${hidden ? sql`` : sql`WHERE n = 1 OR n % 2 = 0`}`);
    if (hidden) {
      await tx.execute(sql`UPDATE workspaces SET visibility = ${MATTER_VISIBILITY.assignedOnly}
        FROM generate_series(1, ${count}::integer) series(n) WHERE id = ${id}`);
    }
    await tx.execute(sql`INSERT INTO workspace_search_documents
      (workspace_id, organization_id, title, searchable_text, tsv, updated_at)
      SELECT ${id}, ${organizationId}, title, body, ${vector(sql`title || ' ' || body`)},
        ${FIXTURE_TIME} + (n % 60) * interval '1 day'
      FROM (SELECT n, 'Matter ' || n AS title,
          ${words(sql`(n + ${PLANTED - 1})`, step === "base")} AS body ${series}) matters`);
    await tx.execute(sql`INSERT INTO properties (id, workspace_id, name, status, content, tool, created_at)
      SELECT ${idSql("property", step, n)}, ${id}, 'File', 'fresh',
        '{"version":1,"type":"file"}'::jsonb, '{"version":1,"type":"manual-input"}'::jsonb,
        ${FIXTURE_TIME} ${series}`);
  });
};

/** The matter each document of a step lies in. */
const matterOf = (step: GlobalSearchStep, kind: "matter" | "property") => {
  const base = STEP_SIZES.base.matters;
  if (step === "hidden") {
    return idSql(
      kind,
      "hidden",
      sql`1 + n % ${STEP_SIZES.hidden.matters}::integer`,
    );
  }
  if (step === "base") {
    return idSql(
      kind,
      "base",
      sql`CASE WHEN n % 10 = 0 THEN 1 ELSE 2 + n % ${base - 1}::integer END`,
    );
  }
  const all = base + STEP_SIZES.matters.matters;
  return sql`CASE
    WHEN n % 10 = 0 THEN ${idSql(kind, "base", sql`1`)}
    WHEN n % ${all}::integer < ${base}::integer
      THEN ${idSql(kind, "base", sql`1 + n % ${all}::integer`)}
    ELSE ${idSql(kind, "matters", sql`1 + n % ${all}::integer - ${base}::integer`)} END`;
};

/**
 * The triggers that work out a document's display name, row by row, twice per
 * document. The seed writes the name itself; they are most of its time.
 */
const DISPLAY_NAME_TRIGGERS = [
  { table: "entities", trigger: "entities_refresh_display_name_after_write" },
  {
    table: "fields",
    trigger: "fields_refresh_entity_display_name_after_write",
  },
] as const;

const setDisplayNameTriggers = async (
  database: GatedTestDb,
  state: "DISABLE" | "ENABLE",
) => {
  for (const { table, trigger } of DISPLAY_NAME_TRIGGERS) {
    // db-await-in-loop: two tables; ALTER TABLE takes one per statement.
    await database.execute(
      sql.raw(`ALTER TABLE ${table} ${state} TRIGGER ${trigger}`),
    );
  }
};

const seedDocuments = async (database: GatedTestDb, step: GlobalSearchStep) => {
  const count = STEP_SIZES[step].documents;
  await setDisplayNameTriggers(database, "DISABLE");
  const n = sql`n`;
  const id = idSql("document", step, n);
  const version = idSql("version", step, n);
  const matter = matterOf(step, "matter");
  const organizationId =
    step === "hidden"
      ? sql`CASE WHEN (1 + n % ${STEP_SIZES.hidden.matters}::integer) % 2 = 0
          THEN ${OTHER_ORGANIZATION_ID} ELSE ${ORGANIZATION_ID} END`
      : sql`${ORGANIZATION_ID}`;
  const updatedAt = sql`${FIXTURE_TIME} + (n % 60) * interval '1 day' + n * interval '1 second'`;
  let last = 0;
  while (last < count) {
    const first = last + 1;
    const size = first === 1 ? FIRST_CHUNK_ROWS : CHUNK_ROWS;
    last = Math.min(last + size, count);
    const series = sql`FROM generate_series(${first}::integer, ${last}::integer) series(n)`;
    // db-await-in-loop: bounded chunks keep each statement inside its timeout.
    await database.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO entities
        (id, workspace_id, kind, name, display_name, last_edited_by, created_at, updated_at)
        SELECT ${id}, ${matter}, 'document', 'rozsudek ' || n || '.pdf', 'rozsudek ' || n || '.pdf',
          (ARRAY[${USER_IDS.member}, ${USER_IDS.owner}, ${USER_IDS.external}]::text[])[1 + n % 3],
          ${FIXTURE_TIME}, ${updatedAt} ${series}`);
      await tx.execute(sql`INSERT INTO entity_versions (id, workspace_id, entity_id)
        SELECT ${version}, ${matter}, ${id} ${series}`);
      await tx.execute(sql`UPDATE entities e SET current_version_id = ${version}
        ${series} WHERE e.id = ${id}`);
      await tx.execute(sql`INSERT INTO fields
        (id, workspace_id, property_id, entity_version_id, content)
        SELECT ${idSql("field", step, n)}, ${matter}, ${matterOf(step, "property")}, ${version},
          jsonb_build_object('type', 'file', 'version', 1, 'mimeType',
            (ARRAY[${PDF_MIME_TYPE}, ${DOCX_MIME_TYPE}, 'message/rfc822', 'text/plain']::text[])[1 + n % 4])
        ${series}`);
      await tx.execute(sql`INSERT INTO extracted_content
        (entity_id, organization_id, workspace_id, source_entity_version_id, source_field_id,
          ciphertext, iv, char_count, extracted_at)
        SELECT ${id}, ${organizationId}, ${matter}, ${version}, ${idSql("field", step, n)},
          '\\x00'::bytea, '\\x00'::bytea, 1, ${FIXTURE_TIME} ${series}`);
      await tx.execute(sql`INSERT INTO search_documents
        (entity_id, workspace_id, organization_id, kind, title, searchable_text, language, tsv, updated_at)
        SELECT ${id}, ${matter}, ${organizationId}, 'document', title, body, 'simple',
          ${vector(sql`title || ' ' || body`)}, ${updatedAt}
        FROM (SELECT n, 'rozsudek ' || n || '.pdf' AS title,
          ${words(n, step === "base")} AS body ${series}) documents`);
    });
    if (first === 1) {
      await database.execute(
        sql`ANALYZE entities, entity_versions, fields, properties, workspaces`,
      );
    }
  }
  await setDisplayNameTriggers(database, "ENABLE");
};

const seedContacts = async (database: GatedTestDb) => {
  const n = sql`n`;
  const id = idSql("contact", "base", n);
  const series = sql`FROM generate_series(1, ${CONTACTS}::integer) series(n)`;
  // Contacts admit even their table's owner only inside an organization.
  await withOwnerOrganizationScope(database, ORGANIZATION_ID, async (tx) => {
    await tx.execute(sql`INSERT INTO contacts
      (id, organization_id, type, display_name, created_at, updated_at)
      SELECT ${id}, ${ORGANIZATION_ID}, 'person', 'Contact ' || n, ${FIXTURE_TIME}, ${FIXTURE_TIME} ${series}`);
    await tx.execute(sql`INSERT INTO workspace_contacts
      (id, organization_id, workspace_id, contact_id, role)
      SELECT ${idSql("matterContact", "base", n)}, ${ORGANIZATION_ID},
        ${idSql("matter", "base", sql`1 + (n - 1) % ${STEP_SIZES.base.matters}::integer`)},
        ${id}, 'client' ${series}`);
    await tx.execute(sql`INSERT INTO contact_search_documents
      (contact_id, organization_id, contact_type, title, searchable_text, tsv, updated_at)
      SELECT ${id}, ${ORGANIZATION_ID}, 'person', title, body,
        ${vector(sql`title || ' ' || body`)}, ${FIXTURE_TIME} + (n % 60) * interval '1 day'
      FROM (SELECT n, 'Contact ' || n AS title,
        ${words(sql`(n + ${PLANTED - 1})`, true)} AS body ${series}) contacts`);
  });
};

/** Chats of the three callers in `base`, of their colleague in `hidden`. */
const seedChats = async (database: GatedTestDb, step: GlobalSearchStep) => {
  const n = sql`n`;
  const id = idSql("chat", step, n);
  const reader =
    step === "hidden"
      ? sql`${COLLEAGUE_ID}`
      : sql`(ARRAY[${USER_IDS.external}, ${USER_IDS.member}, ${USER_IDS.owner}]::text[])[1 + n % 3]`;
  const series = sql`FROM generate_series(1, ${STEP_SIZES[step].chats}::integer) series(n)`;
  await database.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO chat_threads
      (id, user_id, organization_id, title, title_source, created_at, updated_at)
      SELECT ${id}, ${reader}, ${ORGANIZATION_ID}, 'Chat ' || n, 'user', ${FIXTURE_TIME}, ${FIXTURE_TIME} ${series}`);
    await tx.execute(sql`INSERT INTO chat_thread_search_documents
      (thread_id, title, searchable_text, tsv, updated_at)
      SELECT ${id}, title, body, ${vector(sql`title || ' ' || body`)},
        ${FIXTURE_TIME} + (n % 60) * interval '1 day'
      FROM (SELECT n, 'Chat ' || n AS title,
        ${words(sql`(1 + (n - 1) / 3 + ${PLANTED - 1})`, step === "base")} AS body ${series}) chats`);
  });
};

/** Adds one step's rows to the office and freezes its statistics. */
export const seedGlobalSearchStep = async (
  database: GatedTestDb,
  step: GlobalSearchStep,
) =>
  await withSeededTableMaintenance(database, async () => {
    const lap = seedStepClock(`global search ${step}`);
    if (step === "base") {
      await seedPeople(database);
    }
    if (STEP_SIZES[step].matters > 0) {
      await seedMatters(database, step);
      lap("matters");
    }
    if (STEP_SIZES[step].documents > 0) {
      await seedDocuments(database, step);
      lap("documents");
    }
    if (step === "base") {
      await seedContacts(database);
      lap("contacts");
    }
    if (STEP_SIZES[step].chats > 0) {
      await seedChats(database, step);
      lap("chats");
    }
  });
