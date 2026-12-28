import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { SkillBuildSource } from "@stll/api-contract/skill-build";
import { rejectionOf } from "@stll/property-testing/rejection";

import { ACCOUNT_EXPORT_PROJECTIONS } from "@/api/account-export-projections";
import type { SafeDb } from "@/api/db/safe-db";
import {
  caseLawRemovedDecisions,
  caseLawWithdrawalStatus,
  skillBuilds,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  createSkillBuildTool,
  SKILL_BUILD_TOOL_NAME,
} from "@/api/handlers/chat/tools/skill-build-tool";
import createSkillBuild from "@/api/handlers/skill-builds/create";
import { createGetSkillBuildByThread } from "@/api/handlers/skill-builds/get-by-thread";
import { createUpdateSkillBuild } from "@/api/handlers/skill-builds/update";
import { readSkillBuildsPage } from "@/api/lib/account-export/pages";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  type ReadWithdrawnCopies,
  readWithdrawnCopyProjection,
} from "@/api/lib/case-law/withdrawn-copy-read";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { SkillBuildResponse } from "@/api/lib/skill-builds/response";
import {
  handlerFailure,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { createOrganizationScopedTestDb } from "@/api/tests/helpers/handler-context";
import { asTestExecutable, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const MARKER = "Withdrawn by publisher";

let testDb: TestDatabase;
let ids: TestIds;
const withdrawn: SafeId<"caseLawDecision">[] = [];

/**
 * What the corpus answers. The store asks inside its own transaction, which
 * holds the test database's only connection, so the status is read before.
 */
let withdrawnRows: { decisionId: SafeId<"caseLawDecision"> }[] = [];
const refreshCorpus = async () => {
  withdrawnRows = await testDb
    .select({ decisionId: caseLawWithdrawalStatus.decisionId })
    .from(caseLawWithdrawalStatus);
};
const corpus = asTestRaw<CaseLawPublicReadDb>(async () => withdrawnRows);
const reader: ReadWithdrawnCopies = async (options) =>
  await readWithdrawnCopyProjection({ ...options, caseLawDb: corpus });
const unavailable = asTestRaw<CaseLawPublicReadDb>(async () => {
  throw new TypeError("The public corpus is unavailable");
});
/** The real reader over a corpus that does not answer. */
const failingReader: ReadWithdrawnCopies = async (options) =>
  await readWithdrawnCopyProjection({ ...options, caseLawDb: unavailable });

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

const restoreDecisions = async () => {
  await testDb
    .delete(caseLawRemovedDecisions)
    .where(inArray(caseLawRemovedDecisions.decisionId, withdrawn));
  await refreshCorpus();
};

// The export reads every build of the author, so none may outlive its test.
afterEach(async () => {
  await testDb.delete(skillBuilds);
  await restoreDecisions();
});

afterAll(async () => {
  await releaseRlsFixture();
});

const author = () => ({ organizationId: ids.orgA, userId: ids.userA1 });

const STATUTE_ELI = "/eli/cz/sb/2012/89";
const STATUTE: SkillBuildSource = {
  kind: "statute",
  title: "Občanský zákoník",
  lawAsOf: null,
  note: null,
  reference: { type: "eli", eli: STATUTE_ELI },
};

/** A build with a decision, which is then withdrawn, and a statute. */
const withdrawnBuild = async () => {
  const threadId = createSafeId<"chatThread">();
  const decisionId = createSafeId<"caseLawDecision">();
  const decision: SkillBuildSource = {
    kind: "case_law",
    title: "Rozhodnutí o zpoždění",
    lawAsOf: null,
    note: "Tři hodiny a více",
    reference: { type: "decision", decisionId },
  };
  const created = await createSkillBuild.handler(
    skillHandlerContext({
      testDb,
      ...author(),
      body: { mode: "stella", threadId },
    }),
  );
  expect(handlerFailure(created)).toBeNull();
  await testDb
    .update(skillBuilds)
    .set({ sources: [decision, STATUTE] })
    .where(eq(skillBuilds.threadId, threadId));
  await testDb.insert(caseLawRemovedDecisions).values({ decisionId });
  withdrawn.push(decisionId);
  await refreshCorpus();
  return {
    decision,
    decisionId,
    marked: { ...decision, title: MARKER, note: MARKER },
    threadId,
  };
};

const open = async (
  threadId: SafeId<"chatThread">,
  readWithdrawnCopies: ReadWithdrawnCopies = reader,
) =>
  await createGetSkillBuildByThread({ readWithdrawnCopies }).handler(
    skillHandlerContext({ testDb, ...author(), params: { threadId } }),
  );

const readBuild = async (
  threadId: SafeId<"chatThread">,
): Promise<SkillBuildResponse> => {
  const result = await open(threadId);
  return "build" in result && result.build !== null
    ? result.build
    : panic("Expected the build");
};

const save = async (
  build: SkillBuildResponse,
  sources: readonly SkillBuildSource[],
) =>
  await createUpdateSkillBuild({ readWithdrawnCopies: reader }).handler(
    skillHandlerContext({
      testDb,
      ...author(),
      params: { skillBuildId: build.id },
      body: { expectedUpdatedAt: build.updatedAt, sources },
    }),
  );

const storedSources = async (threadId: SafeId<"chatThread">) => {
  const rows = await testDb
    .select({ sources: skillBuilds.sources })
    .from(skillBuilds)
    .where(eq(skillBuilds.threadId, threadId));
  return rows.at(0)?.sources;
};

const callTool = async (
  threadId: SafeId<"chatThread">,
  input: Record<string, unknown> = {},
  readWithdrawnCopies: ReadWithdrawnCopies = reader,
): Promise<unknown> => {
  const tool =
    asTestExecutable(
      createSkillBuildTool({
        readWithdrawnCopies,
        interfaceLanguage: "en",
        memberRole: sessionMemberRole("member"),
        owner: author(),
        recordAuditEvent: async () => undefined,
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [], ids.orgA, ids.userA1),
        ),
        threadId,
      })[SKILL_BUILD_TOOL_NAME],
    ) ?? panic("Expected the build tool");
  return await (tool.execute ?? panic("Expected an executable tool"))(input);
};

const exportBuilds = async (
  readWithdrawnCopies: ReadWithdrawnCopies = reader,
) =>
  await readSkillBuildsPage({
    readWithdrawnCopies,
    cursor: null,
    narrowScopedDb: createOrganizationScopedTestDb(testDb, author()),
    projections: ACCOUNT_EXPORT_PROJECTIONS,
    ...author(),
  });

describe("a source whose decision was withdrawn", () => {
  test("reads as withdrawn on the page, in the chat and in the export", async () => {
    const { decision, marked, threadId } = await withdrawnBuild();
    expect((await readBuild(threadId)).sources).toEqual([marked, STATUTE]);
    expect(JSON.stringify(await callTool(threadId))).not.toContain(
      decision.title,
    );
    expect(await callTool(threadId)).toMatchObject({
      build: { sources: [{ title: MARKER }, { title: STATUTE.title }] },
    });
    const exported = (await exportBuilds()).map(({ value }) => value);
    expect(exported).toContainEqual(
      expect.objectContaining({ threadId, sources: [marked, STATUTE] }),
    );
    expect(JSON.stringify(exported)).not.toContain(decision.title);
  });

  test("is not read at all when its state cannot be looked up", async () => {
    const { threadId } = await withdrawnBuild();
    const failures: unknown[] = [];
    const recordingReader: ReadWithdrawnCopies = async (options) => {
      const read = failingReader(options);
      failures.push(await rejectionOf(read));
      return await read;
    };
    expect(handlerFailure(await open(threadId, recordingReader))).toMatchObject(
      { code: 500 },
    );
    expect(
      await rejectionOf(callTool(threadId, {}, recordingReader)),
    ).toMatchObject({
      _tag: "ChatToolError",
      message: "The skill build could not be read or written; try again.",
    });
    // Neither answer names its cause, so the reads behind them do.
    expect(failures).toMatchObject([
      { _tag: "CaseLawWithdrawalReadError" },
      { _tag: "CaseLawWithdrawalReadError" },
    ]);
    expect(await rejectionOf(exportBuilds(failingReader))).toMatchObject({
      _tag: "CaseLawWithdrawalReadError",
    });
  });

  test("keeps its stored row through a save from the page and the chat", async () => {
    const { decision, decisionId, marked, threadId } = await withdrawnBuild();
    const saved = await save(await readBuild(threadId), [marked]);
    expect(saved).toMatchObject({ sources: [marked] });
    expect(await storedSources(threadId)).toEqual([decision]);

    const { updatedAt } = await readBuild(threadId);
    await callTool(threadId, {
      basedOn: updatedAt,
      sources: [
        {
          kind: "case_law",
          title: "Another title",
          referenceType: "decision",
          reference: decisionId,
        },
        {
          kind: "statute",
          title: STATUTE.title,
          referenceType: "eli",
          reference: STATUTE_ELI,
        },
      ],
    });
    expect(await storedSources(threadId)).toEqual([decision, STATUTE]);
  });

  test("can be removed, and does not come back without its words", async () => {
    const { marked, threadId } = await withdrawnBuild();
    const removed = await save(await readBuild(threadId), [STATUTE]);
    expect(removed).toMatchObject({ sources: [STATUTE] });
    expect(await storedSources(threadId)).toEqual([STATUTE]);

    const again = await save(await readBuild(threadId), [marked, STATUTE]);
    expect(handlerFailure(again)?.code).toBe(422);
    expect(await storedSources(threadId)).toEqual([STATUTE]);
  });

  test("keeps its words when the decision came back before the save", async () => {
    const { decision, marked, threadId } = await withdrawnBuild();
    const read = await readBuild(threadId);
    await restoreDecisions();
    expect(await save(read, [marked])).toMatchObject({ sources: [decision] });
    expect(await storedSources(threadId)).toEqual([decision]);
  });
});

test("a build without decision sources is read without a lookup", async () => {
  const { threadId } = await withdrawnBuild();
  await testDb
    .update(skillBuilds)
    .set({ sources: [STATUTE] })
    .where(eq(skillBuilds.threadId, threadId));
  expect(await open(threadId, failingReader)).toMatchObject({
    build: { sources: [STATUTE] },
  });
});
