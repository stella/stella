import entry0 from "./request.caseLaw.browseCalendar";
import entry1 from "./request.caseLaw.browseCourts";
import entry2 from "./request.caseLaw.latestDecisions";
import entry3 from "./request.caseLaw.listDecisions";
import entry4 from "./request.caseLaw.previewCaseLawResultsTool";
import entry5 from "./request.caseLaw.searchCaseLawTool";
import entry6 from "./request.caseLaw.searchDecisionFacets";
import entry7 from "./request.caseLaw.searchDecisions";
import entry8 from "./scheduled.agentSkills.cleanOriginalObjects";
import entry9 from "./scheduled.agentSkills.watchLawChanges";
import entry10 from "./scheduled.caseLaw.backfillProvisionState";
import entry11 from "./scheduled.caseLaw.redactionTombstones.v3";
import entry12 from "./scheduled.caseLaw.refreshCoverage";
import entry13 from "./scheduled.caseLaw.refreshSitemapShards";
import entry14 from "./scheduled.caseLaw.reportFreshness";
import entry15 from "./scheduled.chat.sendLimitReminders";
import entry16 from "./scheduled.chat.sweepCommandReceipts";
import entry17 from "./scheduled.chat.sweepSubagentRuns";
import entry18 from "./scheduled.contacts.sweepExtractionUploads";
import entry19 from "./scheduled.dataExports.maintain";
import entry20 from "./scheduled.dictation.deleteKeptTranscripts";
import entry21 from "./scheduled.flows.reconcileSchedules";
import entry22 from "./scheduled.legalHolds.finishMatterDeletions";
import entry23 from "./scheduled.legislation.backfillExpressionIds";
import entry24 from "./scheduled.library.recountUsage";
import entry25 from "./scheduled.referenceRates.refresh";
import entry26 from "./scheduled.requests.sweepReceipts";
import entry27 from "./scheduled.sharepoint.syncPoll";
import entry28 from "./scheduled.skillBlindTests.reconcileQueuedRuns";
import entry29 from "./scheduled.skillBlindTests.sweepExpired";
import entry30 from "./scheduled.softLaw.sync";
import entry31 from "./scheduled.usage.eraseHostedCustomers";
import entry32 from "./scheduled.usage.reconcilePolicySeeds";
import entry33 from "./statement.caseLaw.backgroundReplayProbe";
import entry34 from "./statement.caseLaw.courtCatalogPage";
import entry35 from "./statement.caseLaw.coverageSources";
import entry36 from "./statement.caseLaw.decisionResolutionSnapshot";
import entry37 from "./statement.caseLaw.euCompletionPage";
import entry38 from "./statement.caseLaw.quoteRecord";
import entry39 from "./statement.caseLaw.servableCandidateRevisions";
import entry40 from "./statement.documents.searchHits";
import entry41 from "./statement.legislation.candidateRows";
import entry42 from "./statement.legislation.sitemapSnapshot";

export default {
  "request.caseLaw.browseCalendar": entry0,
  "request.caseLaw.browseCourts": entry1,
  "request.caseLaw.latestDecisions": entry2,
  "request.caseLaw.listDecisions": entry3,
  "request.caseLaw.previewCaseLawResultsTool": entry4,
  "request.caseLaw.searchCaseLawTool": entry5,
  "request.caseLaw.searchDecisionFacets": entry6,
  "request.caseLaw.searchDecisions": entry7,
  "scheduled.agentSkills.cleanOriginalObjects": entry8,
  "scheduled.agentSkills.watchLawChanges": entry9,
  "scheduled.caseLaw.backfillProvisionState": entry10,
  "scheduled.caseLaw.redactionTombstones.v3": entry11,
  "scheduled.caseLaw.refreshCoverage": entry12,
  "scheduled.caseLaw.refreshSitemapShards": entry13,
  "scheduled.caseLaw.reportFreshness": entry14,
  "scheduled.chat.sendLimitReminders": entry15,
  "scheduled.chat.sweepCommandReceipts": entry16,
  "scheduled.chat.sweepSubagentRuns": entry17,
  "scheduled.contacts.sweepExtractionUploads": entry18,
  "scheduled.dataExports.maintain": entry19,
  "scheduled.dictation.deleteKeptTranscripts": entry20,
  "scheduled.flows.reconcileSchedules": entry21,
  "scheduled.legalHolds.finishMatterDeletions": entry22,
  "scheduled.legislation.backfillExpressionIds": entry23,
  "scheduled.library.recountUsage": entry24,
  "scheduled.referenceRates.refresh": entry25,
  "scheduled.requests.sweepReceipts": entry26,
  "scheduled.sharepoint.syncPoll": entry27,
  "scheduled.skillBlindTests.reconcileQueuedRuns": entry28,
  "scheduled.skillBlindTests.sweepExpired": entry29,
  "scheduled.softLaw.sync": entry30,
  "scheduled.usage.eraseHostedCustomers": entry31,
  "scheduled.usage.reconcilePolicySeeds": entry32,
  "statement.caseLaw.backgroundReplayProbe": entry33,
  "statement.caseLaw.courtCatalogPage": entry34,
  "statement.caseLaw.coverageSources": entry35,
  "statement.caseLaw.decisionResolutionSnapshot": entry36,
  "statement.caseLaw.euCompletionPage": entry37,
  "statement.caseLaw.quoteRecord": entry38,
  "statement.caseLaw.servableCandidateRevisions": entry39,
  "statement.documents.searchHits": entry40,
  "statement.legislation.candidateRows": entry41,
  "statement.legislation.sitemapSnapshot": entry42,
} as const;
