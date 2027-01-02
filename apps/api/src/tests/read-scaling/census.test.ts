import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import readBudgetLedger from "@/api/lib/db/read-budgets-unmeasured.json";
import { isRecord } from "@/api/lib/type-guards";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import { PUBLIC_CORPUS_ROUTE_POLICY } from "@/api/public-corpus-policy";
import { apiApp } from "@/api/server";
import { MEASURED_REQUEST_SURFACES } from "@/api/tests/query-perf/request-surface-definition";

import {
  ledgerGitEnv,
  runLedgerMembershipGuard,
} from "../../../../../scripts/ledger-membership.ts";
import { accountExportDownloadScalingScenario } from "./account-exports";
import apiLedger from "./api-scaling-ledger.json";
import { approvalQueueCountScalingScenario } from "./approval-queue-count";
import { asicPreviewScalingScenario } from "./asic-preview";
import { businessRegistryFilingsScalingScenario } from "./business-registry-filings";
import { cadesPreviewScalingScenario } from "./cades-preview";
import {
  browseCalendarScalingScenario,
  browseCourtsScalingScenario,
} from "./case-law-browse-hubs";
import { chatActiveRunsScalingScenario } from "./chat-active-runs";
import { agentPermissionsScalingScenario } from "./chat-agent-permissions";
import { chatBackgroundTasksScalingScenario } from "./chat-background-tasks";
import { browserSiteGrantsScalingScenario } from "./chat-browser-site-grants";
import { browserSiteNotesScalingScenario } from "./chat-browser-site-notes";
import { chatLimitReminderScalingScenario } from "./chat-limit-reminder";
import { chatLocalFilesUndoScalingScenario } from "./chat-local-files-undo";
import { chatLocalRunStepContentScalingScenario } from "./chat-local-run-step-content";
import { chatLocalRunnersScalingScenario } from "./chat-local-runners";
import { chatMcpAppBundleScalingScenario } from "./chat-mcp-app-bundle";
import {
  chatQueuedMessageReadScalingScenario,
  chatQueueReadScalingScenario,
} from "./chat-queue";
import { chatThreadShareScalingScenarios } from "./chat-thread-shares";
import { chatPinnedThreadsScalingScenario } from "./chat-threads";
import { chatWaitingCallInputScalingScenario } from "./chat-waiting-call-input";
import { citationCheckApiScalingScenario } from "./citation-check";
import { claimCommentScalingScenarios } from "./claim-comments";
import { reviewHistoryScalingScenarios } from "./claim-review-history";
import { clientInvoicePrefillScalingScenario } from "./client-invoice-prefill";
import {
  conflictCheckListScalingScenario,
  conflictCheckReadScalingScenario,
} from "./conflict-checks";
import { dataBoxPreviewScalingScenario } from "./data-box-preview";
import { dataBoxSettingsScalingScenarios } from "./data-box-settings";
import { dataExportReadScalingScenarios } from "./data-exports";
import { decisionAnchorRedirectsScalingScenario } from "./decision-anchor-redirects";
import { decisionFilterValidationScalingScenario } from "./decision-filter-validation";
import { decisionSummaryScalingScenario } from "./decision-summary";
import { desktopBatchUndoScalingScenario } from "./desktop-batch-undo";
import { desktopCalendarEventsScalingScenario } from "./desktop-calendar-events";
import { desktopDayEntriesScalingScenario } from "./desktop-day-entries";
import { desktopLinkOptionsScalingScenario } from "./desktop-link-options";
import { desktopRunnerUpgradeScalingScenario } from "./desktop-runner-upgrade";
import {
  desktopDictationCleanupModelsScalingScenario,
  desktopDictationModelsScalingScenario,
  dictationCleanupModelsScalingScenario,
  dictationModelsScalingScenario,
  dictationScalingScenario,
} from "./dictation";
import { learnedFixesScalingScenarios } from "./dictation-learned-fixes";
import { dictationVocabularyScalingScenarios } from "./dictation-vocabulary";
import {
  documentAnnotationScalingScenarios,
  markedPdfDownloadScalingScenario,
} from "./document-annotations";
import { eInvoicePreviewScalingScenario } from "./e-invoice";
import { emailReadingScalingScenario } from "./email-reading";
import { emailSkillsScalingScenario } from "./email-skills";
import { fileContentScalingScenario } from "./file-content";
import { fileDeliveryScalingScenario } from "./file-delivery";
import { filePartListScalingScenario } from "./file-part-list";
import {
  globalSearchAggregationsScalingScenario,
  globalSearchHitsScalingScenario,
} from "./global-search-split";
import { graphToolsScalingScenarios } from "./graph-tools";
import { hiddenTextScalingScenario } from "./hidden-text";
import { inboxScalingScenarios } from "./inbox";
import { internalLibraryScalingScenarios } from "./internal-library";
import { invoicePaymentScalingScenarios } from "./invoice-payments";
import { invoiceSendScalingScenarios } from "./invoice-sends";
import { legalHoldScalingScenarios } from "./legal-holds";
import { legislationMatterLinkScalingScenarios } from "./legislation-matter-links";
import { exactIconScalingScenario } from "./link-icons";
import { mailboxScalingScenario } from "./mailbox";
import { matterDeadlineScalingScenarios } from "./matter-deadlines";
import { matterVocabularyScalingScenario } from "./matter-vocabulary";
import mcpLedger from "./mcp-scaling-ledger.json";
import { mcpScalingScenarios } from "./mcp-scenarios";
import { memberBillingScalingScenario } from "./member-billing-access";
import { memberCandidatesScalingScenario } from "./member-candidates";
import { memberRoleScalingScenario } from "./member-role";
import { memoryGetScalingScenario } from "./memory-get";
import { mobileClientMetadataScalingScenario } from "./mobile-client-metadata";
import { mobileUpdateScalingScenario } from "./mobile-updates";
import { myLawSuggestionsScalingScenario } from "./my-law-suggestions";
import { myOpenTasksScalingScenario } from "./my-open-tasks";
import { notificationsScalingScenario } from "./notifications";
import { numberSeriesPreviewScalingScenario } from "./number-series-preview";
import { organizationAuditExportScalingScenario } from "./organization-audit-export";
import { organizationCreateScalingScenario } from "./organization-create";
import { organizationGroupScalingScenarios } from "./organization-groups";
import { organizationSlugScalingScenario } from "./organization-slug";
import { outboundActionScalingScenarios } from "./outbound-actions";
import { outlookClientMetadataScalingScenario } from "./outlook-client-metadata";
import { pinSyncScalingScenario } from "./pin-sync";
import { rateCardScalingScenarios } from "./rate-cards";
import { rateSuggestionScalingScenario } from "./rate-suggestions";
import { recordingTranscriptionsScalingScenarios } from "./recording-transcriptions";
import {
  matterRecoveryDraftDownloadScalingScenario,
  matterRecoveryDraftListScalingScenario,
  recoveryDraftDownloadScalingScenario,
  recoveryDraftListScalingScenario,
} from "./recovery-drafts";
import { savedSearchReadScalingScenario } from "./saved-searches";
import {
  type HandlerOwner,
  readScenarioRegistry,
  scenarioMembershipViolations,
} from "./scenario-membership";
import { readScalingScenarios } from "./scenarios";
import { settlementAccountScalingScenarios } from "./settlement-accounts";
import {
  sharepointAccessPolicyScalingScenario,
  sharepointMatterReadersScalingScenario,
} from "./sharepoint-access";
import { sharepointBrowseScalingScenarios } from "./sharepoint-browse";
import { sharepointCapabilitiesScalingScenario } from "./sharepoint-capabilities";
import { sharepointConflictScalingScenario } from "./sharepoint-conflicts";
import { sharepointLinkScalingScenario } from "./sharepoint-links";
import { sharepointWriteRunScalingScenario } from "./sharepoint-write-runs";
import { signaturePreviewScalingScenario } from "./signature-preview";
import { signedDossierPreviewScalingScenario } from "./signed-dossier";
import { similarDocumentsScalingScenarios } from "./similar-documents";
import { skillAccessScalingScenarios } from "./skill-access";
import {
  skillBlindTestDetailScalingScenario,
  skillBlindTestListScalingScenario,
} from "./skill-blind-tests";
import {
  skillBuildReadScalingScenario,
  skillCitationCheckScalingScenario,
  skillCitationDecisionScalingScenario,
  skillCitationReviewScalingScenario,
} from "./skill-builds";
import { skillExportScalingScenarios } from "./skill-export";
import { skillMonitorScalingScenarios } from "./skill-monitor";
import { skillProposalBaseScenario } from "./skill-proposal-base";
import { skillPublicationScalingScenarios } from "./skill-publication";
import {
  softLawReadScalingScenario,
  softLawSearchScalingScenario,
} from "./soft-law";
import { structuredDocumentScalingScenario } from "./structured-document";
import {
  apiScalingSurface,
  mcpScalingSurface,
  methodMovedBaseEntries,
  parseScalingLedger,
  parseTypedScalingLedger,
  rehomedBaseEntries,
  scalingCoverageViolations,
  withNewWriteRoutes,
} from "./surface";
import {
  taskCommentsScalingScenario,
  taskMuteStateScalingScenario,
  taskPeopleScalingScenario,
} from "./task-comments";
import { timeEntryReportScalingScenario } from "./time-entry-report";
import { suggestionRangeScalingScenario } from "./time-suggestion-range";
import {
  endingTextScalingScenario,
  unsavedCopyDeleteScalingScenario,
  unsavedCopyDownloadScalingScenario,
  unsavedCopyKeepScalingScenario,
  unsavedCopyListScalingScenario,
} from "./unsaved-copies";
import {
  verificationChronologyScalingScenarios,
  verificationGraphScalingScenarios,
} from "./verification-graph";
import { verifyQuoteApiScalingScenario } from "./verify-quote";
import { versionChangesScalingScenarios } from "./version-changes";
import { writeScalingScenarios } from "./write-scenarios";
import { zipArchiveScalingScenario } from "./zip-archive";

const repoRoot = path.resolve(import.meta.dir, "../../../../..");
const measuredApiScenarios = [
  globalSearchHitsScalingScenario,
  globalSearchAggregationsScalingScenario,
  savedSearchReadScalingScenario,
  skillBlindTestDetailScalingScenario,
  skillBlindTestListScalingScenario,
  skillBuildReadScalingScenario,
  skillCitationCheckScalingScenario,
  skillCitationReviewScalingScenario,
  skillCitationDecisionScalingScenario,
  ...dataExportReadScalingScenarios,
  ...skillAccessScalingScenarios,
  ...skillExportScalingScenarios,
  ...skillMonitorScalingScenarios,
  skillProposalBaseScenario,
  ...skillPublicationScalingScenarios,
  organizationCreateScalingScenario,
  ...organizationGroupScalingScenarios,
  numberSeriesPreviewScalingScenario,
  matterVocabularyScalingScenario,
  verifyQuoteApiScalingScenario,
  citationCheckApiScalingScenario,
  businessRegistryFilingsScalingScenario,
  ...readScalingScenarios,
  ...writeScalingScenarios,
  memberBillingScalingScenario,
  exactIconScalingScenario,
  decisionSummaryScalingScenario,
  fileContentScalingScenario,
  fileDeliveryScalingScenario,
  decisionAnchorRedirectsScalingScenario,
  decisionFilterValidationScalingScenario,
  browseCalendarScalingScenario,
  browseCourtsScalingScenario,
  accountExportDownloadScalingScenario,
  desktopRunnerUpgradeScalingScenario,
  desktopCalendarEventsScalingScenario,
  chatLocalRunnersScalingScenario,
  chatLocalFilesUndoScalingScenario,
  chatBackgroundTasksScalingScenario,
  chatLocalRunStepContentScalingScenario,
  chatWaitingCallInputScalingScenario,
  chatActiveRunsScalingScenario,
  chatPinnedThreadsScalingScenario,
  ...chatThreadShareScalingScenarios,
  chatLimitReminderScalingScenario,
  chatQueueReadScalingScenario,
  chatQueuedMessageReadScalingScenario,
  agentPermissionsScalingScenario,
  browserSiteGrantsScalingScenario,
  browserSiteNotesScalingScenario,
  conflictCheckListScalingScenario,
  conflictCheckReadScalingScenario,
  chatMcpAppBundleScalingScenario,
  clientInvoicePrefillScalingScenario,
  ...claimCommentScalingScenarios,
  ...reviewHistoryScalingScenarios,
  ...verificationGraphScalingScenarios,
  ...verificationChronologyScalingScenarios,
  ...graphToolsScalingScenarios,
  asicPreviewScalingScenario,
  zipArchiveScalingScenario,
  mailboxScalingScenario,
  filePartListScalingScenario,
  signedDossierPreviewScalingScenario,
  structuredDocumentScalingScenario,
  eInvoicePreviewScalingScenario,
  cadesPreviewScalingScenario,
  signaturePreviewScalingScenario,
  dataBoxPreviewScalingScenario,
  emailReadingScalingScenario,
  ...dataBoxSettingsScalingScenarios,
  ...learnedFixesScalingScenarios,
  ...dictationVocabularyScalingScenarios,
  suggestionRangeScalingScenario,
  timeEntryReportScalingScenario,
  approvalQueueCountScalingScenario,
  mobileClientMetadataScalingScenario,
  desktopLinkOptionsScalingScenario,
  memberRoleScalingScenario,
  outlookClientMetadataScalingScenario,
  ...documentAnnotationScalingScenarios,
  ...recordingTranscriptionsScalingScenarios,
  recoveryDraftListScalingScenario,
  recoveryDraftDownloadScalingScenario,
  matterRecoveryDraftListScalingScenario,
  matterRecoveryDraftDownloadScalingScenario,
  endingTextScalingScenario,
  unsavedCopyListScalingScenario,
  unsavedCopyDownloadScalingScenario,
  unsavedCopyKeepScalingScenario,
  unsavedCopyDeleteScalingScenario,
  ...similarDocumentsScalingScenarios,
  markedPdfDownloadScalingScenario,
  myOpenTasksScalingScenario,
  ...inboxScalingScenarios,
  memberCandidatesScalingScenario,
  taskCommentsScalingScenario,
  taskMuteStateScalingScenario,
  taskPeopleScalingScenario,
  notificationsScalingScenario,
  hiddenTextScalingScenario,
  ...versionChangesScalingScenarios,
  mobileUpdateScalingScenario,
  pinSyncScalingScenario,
  ...invoicePaymentScalingScenarios,
  sharepointCapabilitiesScalingScenario,
  ...invoiceSendScalingScenarios,
  ...settlementAccountScalingScenarios,
  ...outboundActionScalingScenarios,
  ...legalHoldScalingScenarios,
  ...legislationMatterLinkScalingScenarios,
  ...matterDeadlineScalingScenarios,
  dictationScalingScenario,
  desktopDictationModelsScalingScenario,
  desktopDictationCleanupModelsScalingScenario,
  dictationCleanupModelsScalingScenario,
  dictationModelsScalingScenario,
  organizationSlugScalingScenario,
  organizationAuditExportScalingScenario,
  softLawSearchScalingScenario,
  softLawReadScalingScenario,
  ...sharepointBrowseScalingScenarios,
  sharepointLinkScalingScenario,
  sharepointConflictScalingScenario,
  sharepointWriteRunScalingScenario,
  sharepointMatterReadersScalingScenario,
  sharepointAccessPolicyScalingScenario,
  desktopDayEntriesScalingScenario,
  desktopBatchUndoScalingScenario,
  memoryGetScalingScenario,
  ...rateCardScalingScenarios,
  rateSuggestionScalingScenario,
  ...internalLibraryScalingScenarios,
  myLawSuggestionsScalingScenario,
  emailSkillsScalingScenario,
];
const measuredApiReads = [
  ...apiApp.routes
    .filter(({ definition }) =>
      measuredApiScenarios.some(
        (scenario) => scenario.definition === definition,
      ),
    )
    .map(({ method, path: routePath }) => `${method} ${routePath}`),
];
// The request work gate measures these per request, every statement summed,
// at two corpus sizes (`tests/query-perf/request-work.test.ts`); a route a
// read-scaling scenario also measures counts once.
measuredApiReads.push(
  ...MEASURED_REQUEST_SURFACES.routes.filter(
    (id) => !measuredApiReads.includes(id),
  ),
);

const handlerKey = ({ file, exportName }: HandlerOwner) =>
  JSON.stringify([file, exportName]);

test("previously measured scenarios retain their handler or tool identity", async () => {
  const base = treeBaseRevision({ repoRoot });
  const readBaseSource = (file: string) => {
    const result = Bun.spawnSync(["git", "show", `${base}:${file}`], {
      cwd: repoRoot,
      env: ledgerGitEnv(),
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      return panic(
        `Cannot read base scaling registry ${file}: ${result.stderr.toString()}`,
      );
    }
    return result.stdout.toString();
  };
  for (const registry of [
    {
      kind: "api",
      file: "apps/api/src/tests/read-scaling/census.test.ts",
      symbol: "measuredApiScenarios",
      runtimeNames: measuredApiScenarios.map(({ name }) => name),
    },
    {
      kind: "mcp",
      file: "apps/api/src/tests/read-scaling/mcp-scenarios.ts",
      symbol: "mcpScalingScenarios",
      runtimeNames: mcpScalingScenarios.map(({ name }) => name),
    },
  ] as const) {
    const current = readScenarioRegistry({
      ...registry,
      readSource: (file) => readFileSync(path.join(repoRoot, file), "utf-8"),
    });
    expect(current.map(({ name }) => name)).toEqual(registry.runtimeNames);
    for (const entry of current) {
      if (entry.kind !== "api") {
        continue;
      }
      const ownerModule: unknown = await import(
        path.join(repoRoot, entry.handlerOwner.file)
      );
      if (!isRecord(ownerModule)) {
        panic(
          `Missing scaling handler export ${entry.handlerOwner.file}#${entry.handlerOwner.exportName}`,
        );
      }
      const owner = ownerModule[entry.handlerOwner.exportName];
      if (!isRecord(owner)) {
        panic(
          `Scaling owner is not an endpoint definition: ${entry.handlerOwner.file}#${entry.handlerOwner.exportName}`,
        );
      }
      const measured = measuredApiScenarios.find(
        ({ name }) => name === entry.name,
      );
      expect(measured?.definition === owner).toBe(true);
    }
    const baseRegistry = readScenarioRegistry({
      ...registry,
      readSource: readBaseSource,
    });
    // A base handler is live while its module still exports it.
    const liveHandlers = new Set<string>();
    for (const entry of baseRegistry) {
      if (
        entry.kind !== "api" ||
        !existsSync(path.join(repoRoot, entry.handlerOwner.file))
      ) {
        continue;
      }
      const ownerModule: unknown = await import(
        path.join(repoRoot, entry.handlerOwner.file)
      );
      if (
        isRecord(ownerModule) &&
        isRecord(ownerModule[entry.handlerOwner.exportName])
      ) {
        liveHandlers.add(handlerKey(entry.handlerOwner));
      }
    }
    expect(
      scenarioMembershipViolations({
        base: baseRegistry,
        current,
        handlerExists: (owner) => liveHandlers.has(handlerKey(owner)),
      }),
    ).toEqual([]);
  }
});

test("every scaling scenario exercises a mounted API handler", () => {
  for (const scenario of measuredApiScenarios) {
    expect(
      apiApp.routes.some(
        ({ definition }) => definition === scenario.definition,
      ),
    ).toBe(true);
  }
});

test("removing any mounted read scenario makes its coverage fail", () => {
  const surface = apiScalingSurface(apiApp.routes);
  for (const scenario of measuredApiScenarios) {
    const mounted = apiApp.routes.filter(
      ({ definition }) => definition === scenario.definition,
    );
    expect(mounted.length, scenario.name).toBeGreaterThan(0);
    for (const { method, path: routePath } of mounted) {
      const id = `${method} ${routePath}`;
      const reads = surface.reads.includes(id);
      const members = reads ? surface.reads : surface.writes;
      const exemptions = reads
        ? apiLedger.unmeasuredReads
        : apiLedger.pendingWriteHarness;
      expect(measuredApiReads, scenario.name).toContain(id);
      expect(
        scalingCoverageViolations({
          surface: members,
          measured: measuredApiReads.filter(
            (measured) => measured !== id && members.includes(measured),
          ),
          exemptions,
        }),
        scenario.name,
      ).toContain(`unmeasured: ${id}`);
    }
  }
});

const PUBLIC_READ_BASELINE =
  "apps/api/src/tests/read-scaling/public-read-unmeasured.json";

const parseIdList = (text: string, label: string): string[] => {
  const parsed = v.safeParse(v.array(v.string()), JSON.parse(text));
  return parsed.success
    ? parsed.output
    : panic(`${label} must be a list of surface ids`);
};

/**
 * The surfaces of the public-read transport: every route the public corpus
 * policy classes, and every MCP tool such a route exposes.
 */
const publicReadSurface = () => {
  const policy = new Set(
    // A policy key is `METHOD /path` below `/v1`.
    Object.keys(PUBLIC_CORPUS_ROUTE_POLICY).map((key) => {
      const space = key.indexOf(" ");
      return `${key.slice(0, space)} /v1${key.slice(space + 1)}`;
    }),
  );
  const mounted = apiApp.routes.filter(({ method, path: routePath }) =>
    policy.has(`${method} ${routePath}`),
  );
  return {
    routes: mounted,
    tools: mounted.flatMap(({ definition: { config } }) =>
      isRecord(config["mcp"]) &&
      config["mcp"]["type"] === "tool" &&
      typeof config["mcp"]["name"] === "string"
        ? [config["mcp"]["name"]]
        : [],
    ),
  };
};

test("every public-read route declares a read, or unverified while it waits on its baseline", () => {
  const { routes } = publicReadSurface();
  expect(routes.length).toBe(Object.keys(PUBLIC_CORPUS_ROUTE_POLICY).length);
  // `route-effect.test.ts` holds a public unverified route to its baseline.
  expect(
    routes
      .filter(({ definition }) => definition.config.effect === "write")
      .map(({ method, path: routePath }) => `${method} ${routePath}`),
  ).toEqual([]);
});

test("no public-read surface waits in an unmeasured ledger beyond its baseline", () => {
  const { routes, tools } = publicReadSurface();
  const apiExempt = new Set(
    [...apiLedger.unmeasuredReads, ...apiLedger.pendingWriteHarness].map(
      ({ id }) => id,
    ),
  );
  const mcpExempt = new Set(
    [...mcpLedger.unmeasuredReads, ...mcpLedger.pendingWriteHarness].map(
      ({ id }) => id,
    ),
  );
  const budgetExempt = new Set(readBudgetLedger.map(({ id }) => id));
  const waiting = [
    ...routes
      .map(({ method, path: routePath }) => `${method} ${routePath}`)
      .filter((id) => apiExempt.has(id)),
    ...[...new Set(tools)]
      .filter((name) => mcpExempt.has(name) || budgetExempt.has(`mcp:${name}`))
      .map((name) => `mcp:${name}`),
  ].toSorted();
  // The baseline only shrinks: a public read missing from it may not wait,
  // and a listed one that no longer waits must leave it. Nothing here is
  // dated, so no later change fails on a deadline it did not touch.
  const baseline = parseIdList(
    readFileSync(path.join(repoRoot, PUBLIC_READ_BASELINE), "utf-8"),
    PUBLIC_READ_BASELINE,
  );
  expect(
    waiting
      .filter((id) => !baseline.includes(id))
      .map(
        (id) => `${id}: a public read waits unmeasured outside the baseline`,
      ),
  ).toEqual([]);
  expect(
    baseline
      .filter((id) => !waiting.includes(id))
      .map((id) => `${id}: measured or gone; remove it from the baseline`),
  ).toEqual([]);
  expect(
    runLedgerMembershipGuard({
      ledgerRel: PUBLIC_READ_BASELINE,
      repoRoot,
      parseLedger: parseIdList,
      normalizeBaseEntries: ({ entries }) =>
        methodMovedBaseEntries({
          base: entries,
          mounted: apiApp.routes.map(
            ({ method, path: routePath }) => `${method} ${routePath}`,
          ),
        }),
      label: "public-read-unmeasured",
      remediation: "measure the public-read surface instead",
      args: ["--base", treeBaseRevision({ repoRoot })],
    }),
  ).toBe(0);
});

test("every MCP scenario names a registered tool", () => {
  for (const scenario of mcpScalingScenarios) {
    expect(
      DEFAULT_MCP_TOOL_DEFINITIONS.some(({ name }) => name === scenario.name),
    ).toBe(true);
  }
});

for (const { kind, surface, ledger, measured } of [
  {
    kind: "api",
    surface: apiScalingSurface(apiApp.routes),
    ledger: apiLedger,
    measured: measuredApiReads,
  },
  {
    kind: "mcp",
    surface: mcpScalingSurface(DEFAULT_MCP_TOOL_DEFINITIONS),
    ledger: mcpLedger,
    measured: [
      ...mcpScalingScenarios.map(({ name }) => name),
      ...MEASURED_REQUEST_SURFACES.mcpTools,
    ],
  },
]) {
  describe(`${kind} scaling census`, () => {
    test("every exemption carries the typed reason of its section", () => {
      expect(
        parseTypedScalingLedger(ledger, `${kind}-scaling`).unmeasuredReads
          .length,
      ).toBeGreaterThan(0);
    });

    test("every read has an exercised case or reasoned exemption", () => {
      expect(surface.reads.length).toBeGreaterThan(0);
      expect(
        scalingCoverageViolations({
          surface: surface.reads,
          measured: measured.filter((id) => surface.reads.includes(id)),
          exemptions: ledger.unmeasuredReads,
        }),
      ).toEqual([]);
    });

    test("pending write harness entries cover unmeasured non-GET routes", () => {
      expect(surface.writes.length).toBeGreaterThan(0);
      expect(
        scalingCoverageViolations({
          surface: surface.writes,
          measured: measured.filter((id) => surface.writes.includes(id)),
          exemptions: ledger.pendingWriteHarness,
        }),
      ).toEqual([]);
    });

    test("read exemptions and pending write entries can only shrink", () => {
      expect(
        runLedgerMembershipGuard({
          ledgerRel: `apps/api/src/tests/read-scaling/${kind}-scaling-ledger.json`,
          repoRoot,
          parseLedger: parseScalingLedger,
          // A base entry moves to the section its surface's declared effect
          // selects; a write route this change mounts may enter with its
          // reason.
          normalizeBaseEntries: ({ entries }) =>
            withNewWriteRoutes({
              base: rehomedBaseEntries({
                base: methodMovedBaseEntries({
                  base: entries,
                  mounted: [...surface.reads, ...surface.writes],
                }),
                reads: surface.reads,
                writes: surface.writes,
              }),
              current: parseScalingLedger(
                JSON.stringify(ledger),
                `${kind}-scaling`,
              ),
              writes: surface.writes,
            }),
          label: `${kind}-scaling`,
          remediation:
            "add an exercised scaling case instead of a ledger entry",
          args: ["--base", treeBaseRevision({ repoRoot })],
        }),
      ).toBe(0);
    });
  });
}
