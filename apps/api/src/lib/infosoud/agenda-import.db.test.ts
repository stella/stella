// The entries an import adds are found by the search a member runs, once the
// scheduled repair has read the marks the import committed.

import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import type { CaseSearchResult, HearingEvent } from "@stll/infosoud";

import type { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { entities, searchProjectionRepairQueue } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  buildInfoSoudAgendaItems,
  importInfoSoudAgendaItems,
} from "@/api/lib/infosoud/agenda-import";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  REPAIR_SEARCH_PROJECTIONS_TASK,
  repairSearchProjections,
} from "@/api/lib/scheduler/tasks/search-projection-repair";
import { searchGlobal } from "@/api/lib/search/index-global";
import { createTaskEntityHandler } from "@/api/lib/tasks/create-task-entity";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import {
  executeRowsDatabase,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const DUE_AT = new Date("2026-12-24T00:00:00Z");
const CASE_MARK = "12 C 45/2026";

const caseResult = {
  cislo: 12,
  druh: "C",
  rocnik: 2026,
  bcVec: 45,
  nadrizenaOrganizace: null,
  organizace: "OSPHA01",
  typOrganizace: "OS",
  stav: null,
  stavDatum: null,
  napad: null,
  udalosti: [
    {
      udalostId: 1,
      udalost: "ZAHAJ_RIZ",
      poradi: 1,
      datum: "01.12.2026",
      zruseno: false,
      znackaId: {
        cisloSenatu: 12,
        druhVeci: "C",
        bcVec: 45,
        rocnik: 2026,
        organizace: "OSPHA01",
      },
      jednani: [],
    },
  ],
  navazneVeci: [],
  platneK: null,
} satisfies CaseSearchResult;

const hearing = {
  cislo: 12,
  bcVec: 45,
  druh: "C",
  rocnik: 2026,
  datum: "15.01.2027",
  cas: "09:30",
  predmetJednani: null,
  resitel: null,
  jednaniZruseno: false,
  neverejneJednani: false,
  druhJednani: "Jednání",
  vysledek: null,
  datumZapisuVysledku: null,
  jednaciSin: "č. 12",
} satisfies HearingEvent;

let testDb: TestDatabase;
let ids: TestIds;
let db: typeof rootDb;

// timeout: initializes the PGlite schema
beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  db = executeRowsDatabase(testDb);
  const { rows } = await testDb.execute(
    sql`SELECT 1 FROM pg_ts_config WHERE cfgname = 'stella_unaccent'`,
  );
  if (rows.length === 0) {
    await testDb.execute(
      sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
    );
  }
}, 120_000);

afterAll(releaseRlsFixture);

const recordAuditEvent: AuditRecorder = async () => undefined;

const memberDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

const importCase = async () =>
  (
    await memberDb()(
      async (tx) =>
        await importInfoSoudAgendaItems({
          actorUserId: ids.userA1,
          agendaItems: buildInfoSoudAgendaItems(caseResult, [hearing]),
          tx,
          workspaceId: ids.wsA1,
        }),
    )
  ).unwrap();

const createTask = async (name: string) =>
  (
    await Result.gen(() =>
      createTaskEntityHandler({
        safeDb: memberDb(),
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        recordAuditEvent,
        body: { name },
      }),
    )
  ).unwrap().entityId;

const importedEntries = async () =>
  await testDb
    .select({ id: entities.id, name: entities.name })
    .from(entities)
    .where(eq(entities.externalSource, "infosoud"));

const markedAmong = async (entityIds: readonly string[]) =>
  (
    await testDb
      .select({ id: searchProjectionRepairQueue.sourceId })
      .from(searchProjectionRepairQueue)
      .where(inArray(searchProjectionRepairQueue.sourceId, [...entityIds]))
  ).map(({ id }) => id);

const runScheduledRepair = async () => {
  const outcome = await repairSearchProjections({
    db,
    dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
    job: createLeasedSchedulerJobFixture({
      id: "test.agendaImportSearch",
      task: REPAIR_SEARCH_PROJECTIONS_TASK,
      nextRunAt: DUE_AT,
    }),
    logger,
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => undefined,
    signal: new AbortController().signal,
  });
  if (outcome?.isErr()) {
    panic("The scheduled repair failed", outcome.error);
  }
};

const foundByMember = async (query: string) =>
  (
    await searchGlobal(
      {
        query,
        organizationId: ids.orgA,
        userId: ids.userA1,
        accessibleWorkspaceIds: [ids.wsA1],
        selectedWorkspaceIds: [],
        types: ["task"],
        grantedScopes: undefined,
        editedByUserIds: [],
        mimeTypes: [],
        limit: 20,
      },
      {
        scopedDb: executeRowsScopedDb(
          createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
      },
    )
  )
    .unwrap()
    .hits.map(({ id }) => id);

test("a member finds imported court dates by the case mark, like a task", async () => {
  const task = await withLostCommitEffects(
    async () => await createTask(`Replika ${CASE_MARK}`),
  );
  expect(await importCase()).toMatchObject({ created: 2, ok: true });
  const entries = await importedEntries();
  expect(entries.map(({ name }) => name).toSorted()).toEqual([
    `Jednání: ${CASE_MARK}`,
    `Zahájení řízení: ${CASE_MARK} OSPHA01`,
  ]);

  await runScheduledRepair();

  expect((await foundByMember(CASE_MARK)).toSorted()).toEqual(
    [task, ...entries.map(({ id }) => id)]
      .map((id) => `entity:${id}`)
      .toSorted(),
  );
  expect(await markedAmong(entries.map(({ id }) => id))).toEqual([]);
});

test("importing the same court dates again marks nothing", async () => {
  await importCase();
  const entries = await importedEntries();
  await testDb.delete(searchProjectionRepairQueue);

  expect(await importCase()).toMatchObject({ created: 0, skipped: 2 });

  expect(await importedEntries()).toEqual(entries);
  expect(await markedAmong(entries.map(({ id }) => id))).toEqual([]);
});
