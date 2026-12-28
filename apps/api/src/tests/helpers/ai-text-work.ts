import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";

import type { SafeDb } from "@/api/db/safe-db";
import {
  featureEnrolments,
  organizationSettings,
  reportExports,
  templates,
  workspaceViews,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { processReportExport } from "@/api/handlers/reports/report-export-queue";
import { createFillTemplatePreview } from "@/api/handlers/templates/fills/preview";
import { isHttpStatusResponse, unwrapStatus } from "@/api/http/status";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import { memberAIAccessError } from "@/api/lib/ai-config-response";
import {
  customerCompletionDeps,
  type CustomerObjectDeps,
  type CustomerTextDeps,
} from "@/api/lib/ai-execution/customer-completion";
import type { MemberCallsStart } from "@/api/lib/ai-execution/member-action";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import { refusedByComputer } from "@/api/lib/errors/action-unavailable-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedReportExportId } from "@/api/lib/safe-id-boundaries";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  type ComputerBehaviour,
  type ComputerBell,
  connectCompletionComputer,
  createComputerBell,
  createComputerControl,
  disconnectCompletionComputer,
  serveCompletions,
} from "@/api/tests/helpers/completion-computer";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  driverScopedDb,
} from "@/api/tests/helpers/test-transaction";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

export const REPORT_TEMPLATE = createSafeId<"template">();

/** A template whose one field AI writes, for a fill and for a report. */
export const FILLED_TEMPLATE = createSafeId<"template">();

export const REPORT_VIEW = createSafeId<"workspaceView">();

const AI_FIELD_MARKER = '{{ summary | ai("Summarize the lease") }}';

/** An organization's settings that hold no key, as a request reads them. */
export const keylessSettings = (orgAIConfigStatus: OrgAIConfigStatus) =>
  orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable
    ? ({
        orgAIConfig: null,
        orgAIConfigStatus,
        managedAIResidency: null,
        desktopAIActions: null,
        lawSuggestions: null,
        promptCachingEnabled: null,
      } as const)
    : ({
        orgAIConfig: null,
        orgAIConfigStatus,
        managedAIResidency: "eu",
        desktopAIActions: "preferred",
        lawSuggestions: "off",
        promptCachingEnabled: false,
      } as const);

/** A kind that answered no result, with the code its caller got instead. */
export class KindRefusedError extends Error {
  readonly code: string | null;
  readonly text: string;
  constructor(response: unknown) {
    const body = isHttpStatusResponse(response)
      ? unwrapStatus(response).value
      : response;
    super(`the handler answered ${JSON.stringify(body).slice(0, 400)}`);
    this.name = "KindRefusedError";
    const refusal = v.safeParse(
      v.union([
        v.object({ code: v.string(), message: v.string() }),
        // The two background answers of a chat name it beside their absence.
        v.pipe(
          v.object({ absence: v.object({ code: v.string() }) }),
          v.transform(({ absence: { code } }) => ({ code, message: "" })),
        ),
      ]),
      body,
    );
    this.code = refusal.success ? refusal.output.code : null;
    this.text = refusal.success ? refusal.output.message : "";
  }
}

export type ProofDeps = CustomerTextDeps & CustomerObjectDeps;

export const RESETS_AT = "2099-01-01T00:00:00.000Z";

export type ProofCompletionDeps = (safeDb: SafeDb) => ProofDeps;

/** The code of a refusal a document names by its message alone. */
export const codeOfMessage = (message: string): string | null => {
  const gaps = [
    { type: "organization_off" },
    { type: "feature_off" },
    { type: "not_connected" },
    { type: "needs_login" },
    { type: "limited", resetsAt: RESETS_AT },
    { type: "went_away" },
    { type: "not_reached" },
    { type: "lost" },
    { type: "stopped_by_member" },
    { type: "failed" },
    { type: "timed_out" },
    { type: "invalid_answer" },
  ] as const;
  const noModel = new HandlerError({ status: 409, message: "no model" });
  return (
    [
      memberAIAccessError(ORG_AI_CONFIG_STATUS.memberAssignmentRequired),
      ...gaps.map((gap) => refusedByComputer(gap, noModel)),
    ].find((refusal) => refusal !== null && message.includes(refusal.message))
      ?.code ?? null
  );
};

const paragraphsSchema = v.object({
  paragraphs: v.array(v.object({ text: v.string() })),
  aiFieldErrors: v.array(
    v.object({ message: v.string(), code: v.optional(v.string()) }),
  ),
});

/** The test's database, fixture and stored files, once its hooks made them. */
type ProofWorld = { db: TestDatabase; ids: TestIds; store: FakeS3 };

type AiTextWorkOptions = {
  world: () => ProofWorld;
  /** What the cloud can answer structured questions with. */
  cloudObjects?: () => readonly unknown[];
};

/**
 * The member's computer over the real runner control and store, a cloud that
 * counts its dispatches, and the two actions that write many texts: a fill and
 * a report export, run through their own handler and worker.
 */
export const createAiTextWork = ({
  world,
  cloudObjects = () => [],
}: AiTextWorkOptions) => {
  const clock = createTestClock();

  /** The organization's AI config status every handler of the proof reads. */
  const organization: { status: OrgAIConfigStatus } = {
    status: ORG_AI_CONFIG_STATUS.ok,
  };

  /** The proof's computers live in its own database, at its clock's time. */
  const computerStore = () => ({ db: world().db, now: clock.now });

  /** The member the proof acts as. */
  const memberOwner = () => ({
    userId: world().ids.userA1,
    organizationId: world().ids.orgA,
  });

  /** The member's own database handle, outside any workspace. */
  const memberSafeDb = () =>
    asTestRaw<SafeDb>(
      createSafeDb(world().db, [], world().ids.orgA, world().ids.userA1),
    );

  /** The member's computer: connected, with Claude Code taking completions. */
  const connectComputer = async (harness?: DesktopRunnerHarnessReport) =>
    await connectCompletionComputer(computerStore(), memberOwner(), harness);

  const disconnect = async (desktopId: string) => {
    await disconnectCompletionComputer(computerStore(), desktopId);
  };

  const serveComputer = (
    binding: Awaited<ReturnType<typeof connectComputer>>,
    behaviours: ComputerBehaviour | readonly ComputerBehaviour[],
    runBell: ReturnType<typeof createLocalRunBell>,
    bell: ComputerBell,
  ) =>
    serveCompletions(computerStore(), { binding, behaviours, runBell, bell });

  /** Store a template of the member's with one paragraph per given text. */
  const seedTemplate = async (
    id: SafeId<"template">,
    kind: "document" | "report",
    paragraphs: readonly string[],
  ) => {
    const s3Key = `${world().ids.orgA}/templates/${id}.docx`;
    world().store.put(
      envBase.S3_BUCKET,
      s3Key,
      await minimalDocx(
        paragraphs
          .map(
            (text) =>
              `<w:p><w:r><w:t xml:space="preserve">${text.replaceAll('"', "&quot;")}</w:t></w:r></w:p>`,
          )
          .join(""),
      ),
      DOCX_MIME_TYPE,
    );
    const [base] = await world()
      .db.select()
      .from(templates)
      .where(eq(templates.id, world().ids.templateA));
    if (base === undefined) {
      panic("the fixture has no template");
    }
    await world()
      .db.insert(templates)
      .values({
        ...base,
        id,
        kind,
        name: `Template ${id}`,
        s3Key,
        scanState: "scanned",
        manifest: {
          version: 1,
          fields: [
            {
              path: "summary",
              inputType: "text",
              aiPrompt: "Summarize the lease",
            },
          ],
          clauseSlots: [],
        },
      })
      .onConflictDoNothing();
  };

  const seedAiTemplates = async () => {
    await seedTemplate(FILLED_TEMPLATE, "document", [AI_FIELD_MARKER]);
    await seedTemplate(REPORT_TEMPLATE, "report", [AI_FIELD_MARKER]);
    await world()
      .db.insert(workspaceViews)
      .values({
        id: REPORT_VIEW,
        workspaceId: world().ids.wsA1,
        name: "Lease review",
        layout: {
          type: "table",
          version: 1,
          filters: [],
          sorts: [],
          hiddenProperties: [],
          calculations: [],
          columnOrder: [],
          columnPinning: [],
        },
        position: 0,
      });
  };

  /** The completion collaborators of the proof: the cloud counts and answers. */
  const proofDeps = (
    runBell: ReturnType<typeof createLocalRunBell>,
    bell: ComputerBell,
  ) => {
    const cloud = { dispatches: 0 };
    const control = createComputerControl(computerStore(), bell);
    const deps = (safeDb: SafeDb): ProofDeps => ({
      ...customerCompletionDeps(safeDb),
      control,
      runBell,
      generateText: async () => {
        cloud.dispatches += 1;
        return await Promise.resolve("Cloud narrative.");
      },
      generateObject: async (options) => {
        cloud.dispatches += 1;
        const answer = cloudObjects().find(
          (candidate) => v.safeParse(options.outputSchema, candidate).success,
        );
        return await Promise.resolve(v.parse(options.outputSchema, answer));
      },
      answerMs: 10_000,
      pollMs: 50,
    });
    return { cloud, deps };
  };

  /** The member's handles inside the fixture's matter. */
  const inMatter = () => ({
    workspaceId: world().ids.wsA1,
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(
        world().db,
        [world().ids.wsA1],
        world().ids.orgA,
        world().ids.userA1,
      ),
    ),
    scopedDb: driverScopedDb(
      createScopedDb(
        markRlsDatabase(world().db),
        [world().ids.wsA1],
        world().ids.orgA,
        world().ids.userA1,
      ),
    ),
  });

  /** Fill a template of the member's outside any matter, as its preview does. */
  const fillTemplate = async (
    deps: ProofCompletionDeps,
    templateId: SafeId<"template"> = FILLED_TEMPLATE,
  ) => {
    const context = createTestHandlerContext<Record<string, unknown>>({
      audit: NO_AUDIT,
      session: { activeOrganizationId: world().ids.orgA },
      user: { id: world().ids.userA1 },
      safeDb: memberSafeDb(),
      scopedDb: driverScopedDb(
        createScopedDb(
          markRlsDatabase(world().db),
          [],
          world().ids.orgA,
          world().ids.userA1,
        ),
      ),
      getOrgAISettings: async () =>
        await Promise.resolve(keylessSettings(organization.status)),
      params: { templateId },
      body: { values: {} },
    });
    const response: unknown = await createFillTemplatePreview(deps).handler(
      asTestRaw<never>(context),
    );
    const filled = v.safeParse(paragraphsSchema, response);
    if (!filled.success) {
      throw new KindRefusedError(response);
    }
    return filled.output;
  };

  /** Queue an export of the proof's report and return its id. */
  const queueExport = async (
    template: SafeId<"template"> | { builtin: string } = REPORT_TEMPLATE,
  ) => {
    const id = brandPersistedReportExportId(Bun.randomUUIDv7());
    await world()
      .db.insert(reportExports)
      .values({
        id,
        workspaceId: world().ids.wsA1,
        requestedBy: world().ids.userA1,
        templateRef:
          typeof template === "string"
            ? { type: "stored", templateId: template }
            : { type: "builtin", key: template.builtin },
        viewId: REPORT_VIEW,
        layout: {
          type: "table",
          version: 1,
          filters: [],
          sorts: [],
          hiddenProperties: [],
          calculations: [],
          columnOrder: [],
          columnPinning: [],
        },
        status: "queued",
        mode: "download",
        format: "docx",
        aiNarrative: true,
        notificationStatus: "suppressed",
      });
    return id;
  };

  const exportActor = (exportId: SafeId<"reportExport">) => ({
    ...createRootRunActor(
      {
        organizationId: world().ids.orgA,
        workspaceId: world().ids.wsA1,
        userId: world().ids.userA1,
        runId: exportId,
      },
      brandPersistedReportExportId,
      applicationRoleDatabase(world().db),
    ),
    exportId,
  });

  /** Run a queued export as its worker does, and read what became of it. */
  const runExport = async (
    deps: ProofCompletionDeps,
    exportId: SafeId<"reportExport">,
    loadSettings = async () =>
      await Promise.resolve(keylessSettings(organization.status)),
    startsOn?: MemberCallsStart,
  ) => {
    const actor = exportActor(exportId);
    await processReportExport(actor, {
      admission: admitFixtureModelDispatch({
        userId: world().ids.userA1,
        organizationId: world().ids.orgA,
        actionKind: "report-export.background",
        modelTier: MANAGED_MODEL_TIER.standard,
      }),
      signal: new AbortController().signal,
      format: "docx",
      aiNarrative: true,
      ai: { completionDeps: deps, loadSettings },
      ...(startsOn === undefined ? {} : { startsOn }),
    });
    const row = await world().db.query.reportExports.findFirst({
      where: { id: { eq: exportId } },
    });
    if (row === undefined) {
      return panic("the export has no row");
    }
    return row;
  };

  const setPolicy = async (policy: "preferred" | "off") => {
    await world()
      .db.insert(organizationSettings)
      .values({
        id: asTestRaw<SafeId<"organizationSettings">>(Bun.randomUUIDv7()),
        organizationId: world().ids.orgA,
        desktopAIActions: policy,
      })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: { desktopAIActions: policy },
      });
  };

  /** The member's own "Agents on your computer" switch. */
  const setAgents = async (agents: "on" | "off") => {
    const enrolment = {
      organizationId: world().ids.orgA,
      userId: world().ids.userA1,
      featureId: DESKTOP_RUNNER_FEATURE_ID,
    };
    if (agents === "on") {
      await world()
        .db.insert(featureEnrolments)
        .values(enrolment)
        .onConflictDoNothing();
      return;
    }
    await world()
      .db.delete(featureEnrolments)
      .where(
        and(
          eq(featureEnrolments.organizationId, enrolment.organizationId),
          eq(featureEnrolments.userId, enrolment.userId),
          eq(featureEnrolments.featureId, enrolment.featureId),
        ),
      );
  };

  /** A connected computer answering with `behaviours`, until disposed. */
  const serving = async (behaviours: readonly ComputerBehaviour[]) => {
    await setPolicy("preferred");
    await setAgents("on");
    const runBell = createLocalRunBell();
    const bell = createComputerBell();
    const binding = await connectComputer();
    const computer = serveComputer(binding, behaviours, runBell, bell);
    return {
      ...proofDeps(runBell, bell),
      binding,
      computer,
      [Symbol.asyncDispose]: async () => {
        await computer.stop();
        await disconnect(binding.desktopId);
      },
    };
  };

  return {
    clock,
    organization,
    computerStore,
    memberOwner,
    memberSafeDb,
    connectComputer,
    disconnect,
    serveComputer,
    seedTemplate,
    seedAiTemplates,
    proofDeps,
    inMatter,
    fillTemplate,
    queueExport,
    exportActor,
    runExport,
    setPolicy,
    setAgents,
    serving,
  };
};
