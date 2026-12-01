import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import { isRecord } from "@/api/lib/type-guards";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import { apiApp } from "@/api/server";
import { MEASURED_REQUEST_SURFACES } from "@/api/tests/query-perf/request-surface-definition";

import {
  ledgerGitEnv,
  runLedgerMembershipGuard,
} from "../../../../../scripts/ledger-membership.ts";
import { accountExportDownloadScalingScenario } from "./account-exports";
import apiLedger from "./api-scaling-ledger.json";
import { asicPreviewScalingScenario } from "./asic-preview";
import { cadesPreviewScalingScenario } from "./cades-preview";
import {
  browseCalendarScalingScenario,
  browseCourtsScalingScenario,
} from "./case-law-browse-hubs";
import { chatActiveRunsScalingScenario } from "./chat-active-runs";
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
import { desktopCalendarEventsScalingScenario } from "./desktop-calendar-events";
import { desktopDayEntriesScalingScenario } from "./desktop-day-entries";
import { desktopRunnerUpgradeScalingScenario } from "./desktop-runner-upgrade";
import {
  desktopDictationCleanupModelsScalingScenario,
  desktopDictationModelsScalingScenario,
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
import { fileContentScalingScenario } from "./file-content";
import { filePartListScalingScenario } from "./file-part-list";
import { graphToolsScalingScenarios } from "./graph-tools";
import { invoicePaymentScalingScenarios } from "./invoice-payments";
import { invoiceSendScalingScenarios } from "./invoice-sends";
import { legalHoldScalingScenarios } from "./legal-holds";
import { legislationMatterLinkScalingScenarios } from "./legislation-matter-links";
import { exactIconScalingScenario } from "./link-icons";
import { mailboxScalingScenario } from "./mailbox";
import { matterVocabularyScalingScenario } from "./matter-vocabulary";
import mcpLedger from "./mcp-scaling-ledger.json";
import { mcpScalingScenarios } from "./mcp-scenarios";
import { memberBillingScalingScenario } from "./member-billing-access";
import { memberCandidatesScalingScenario } from "./member-candidates";
import { memberRoleScalingScenario } from "./member-role";
import { mobileClientMetadataScalingScenario } from "./mobile-client-metadata";
import { mobileUpdateScalingScenario } from "./mobile-updates";
import { myOpenTasksScalingScenario } from "./my-open-tasks";
import { organizationAuditExportScalingScenario } from "./organization-audit-export";
import { organizationCreateScalingScenario } from "./organization-create";
import { organizationSlugScalingScenario } from "./organization-slug";
import { outboundActionScalingScenarios } from "./outbound-actions";
import { outlookClientMetadataScalingScenario } from "./outlook-client-metadata";
import { rateCardScalingScenarios } from "./rate-cards";
import { recordingTranscriptionsScalingScenarios } from "./recording-transcriptions";
import { savedSearchReadScalingScenario } from "./saved-searches";
import {
  type HandlerOwner,
  readScenarioRegistry,
  scenarioMembershipViolations,
} from "./scenario-membership";
import { readScalingScenarios } from "./scenarios";
import { sharepointBrowseScalingScenarios } from "./sharepoint-browse";
import { sharepointCapabilitiesScalingScenario } from "./sharepoint-capabilities";
import { signaturePreviewScalingScenario } from "./signature-preview";
import { signedDossierPreviewScalingScenario } from "./signed-dossier";
import { similarDocumentsScalingScenarios } from "./similar-documents";
import { skillExportScalingScenarios } from "./skill-export";
import { skillMonitorScalingScenarios } from "./skill-monitor";
import {
  softLawReadScalingScenario,
  softLawSearchScalingScenario,
} from "./soft-law";
import { structuredDocumentScalingScenario } from "./structured-document";
import {
  apiScalingSurface,
  mcpScalingSurface,
  parseScalingLedger,
  scalingCoverageViolations,
  withNewWriteRoutes,
} from "./surface";
import { timeEntryReportScalingScenario } from "./time-entry-report";
import { suggestionRangeScalingScenario } from "./time-suggestion-range";
import {
  verificationChronologyScalingScenarios,
  verificationGraphScalingScenarios,
} from "./verification-graph";
import { verifyQuoteApiScalingScenario } from "./verify-quote";
import { writeScalingScenarios } from "./write-scenarios";
import { zipArchiveScalingScenario } from "./zip-archive";

const repoRoot = path.resolve(import.meta.dir, "../../../../..");
const measuredApiScenarios = [
  savedSearchReadScalingScenario,
  ...dataExportReadScalingScenarios,
  ...skillExportScalingScenarios,
  ...skillMonitorScalingScenarios,
  organizationCreateScalingScenario,
  matterVocabularyScalingScenario,
  verifyQuoteApiScalingScenario,
  citationCheckApiScalingScenario,
  ...readScalingScenarios,
  ...writeScalingScenarios,
  memberBillingScalingScenario,
  exactIconScalingScenario,
  decisionSummaryScalingScenario,
  fileContentScalingScenario,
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
  chatActiveRunsScalingScenario,
  chatPinnedThreadsScalingScenario,
  ...chatThreadShareScalingScenarios,
  chatLimitReminderScalingScenario,
  chatQueueReadScalingScenario,
  chatQueuedMessageReadScalingScenario,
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
  mobileClientMetadataScalingScenario,
  memberRoleScalingScenario,
  outlookClientMetadataScalingScenario,
  ...documentAnnotationScalingScenarios,
  ...recordingTranscriptionsScalingScenarios,
  ...similarDocumentsScalingScenarios,
  markedPdfDownloadScalingScenario,
  myOpenTasksScalingScenario,
  memberCandidatesScalingScenario,
  mobileUpdateScalingScenario,
  ...invoicePaymentScalingScenarios,
  sharepointCapabilitiesScalingScenario,
  ...invoiceSendScalingScenarios,
  ...outboundActionScalingScenarios,
  ...legalHoldScalingScenarios,
  ...legislationMatterLinkScalingScenarios,
  dictationScalingScenario,
  desktopDictationModelsScalingScenario,
  desktopDictationCleanupModelsScalingScenario,
  dictationModelsScalingScenario,
  organizationSlugScalingScenario,
  organizationAuditExportScalingScenario,
  softLawSearchScalingScenario,
  softLawReadScalingScenario,
  ...sharepointBrowseScalingScenarios,
  desktopDayEntriesScalingScenario,
  ...rateCardScalingScenarios,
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
          // A write route this change mounts may enter with its reason.
          normalizeBaseEntries: ({ entries }) =>
            withNewWriteRoutes({
              base: entries,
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
