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
import entry21 from "./scheduled.legalHolds.finishAccountDeletions";
import entry22 from "./scheduled.legalHolds.finishMatterDeletions";
import entry23 from "./scheduled.legislation.backfillExpressionIds";
import entry24 from "./scheduled.library.recountUsage";
import entry25 from "./scheduled.owedWork.run";
import entry26 from "./scheduled.referenceRates.refresh";
import entry27 from "./scheduled.requests.sweepReceipts";
import entry28 from "./scheduled.sharepoint.reconcileWriteRuns";
import entry29 from "./scheduled.sharepoint.syncPoll";
import entry30 from "./scheduled.skillBlindTests.reconcileQueuedRuns";
import entry31 from "./scheduled.skillBlindTests.sweepExpired";
import entry32 from "./scheduled.softLaw.sync";
import entry33 from "./scheduled.usage.eraseHostedCustomers";
import entry34 from "./scheduled.usage.reconcilePolicySeeds";
import entry35 from "./statement.caseLaw.backgroundReplayProbe";
import entry36 from "./statement.caseLaw.courtCatalogPage";
import entry37 from "./statement.caseLaw.coverageSources";
import entry38 from "./statement.caseLaw.decisionResolutionSnapshot";
import entry39 from "./statement.caseLaw.euCompletionPage";
import entry40 from "./statement.caseLaw.quoteRecord";
import entry41 from "./statement.caseLaw.servableCandidateRevisions";
import entry42 from "./statement.documents.searchHits";
import entry43 from "./statement.legislation.candidateRows";
import entry44 from "./statement.legislation.citedKeys";
import entry45 from "./statement.legislation.sitemapSnapshot";
import entry46 from "./statement.timeEntries.approvalQueueCount";
import entry47 from "./statement.timeEntries.approvalQueuePage";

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
  "scheduled.legalHolds.finishAccountDeletions": entry21,
  "scheduled.legalHolds.finishMatterDeletions": entry22,
  "scheduled.legislation.backfillExpressionIds": entry23,
  "scheduled.library.recountUsage": entry24,
  "scheduled.owedWork.run": entry25,
  "scheduled.referenceRates.refresh": entry26,
  "scheduled.requests.sweepReceipts": entry27,
  "scheduled.sharepoint.reconcileWriteRuns": entry28,
  "scheduled.sharepoint.syncPoll": entry29,
  "scheduled.skillBlindTests.reconcileQueuedRuns": entry30,
  "scheduled.skillBlindTests.sweepExpired": entry31,
  "scheduled.softLaw.sync": entry32,
  "scheduled.usage.eraseHostedCustomers": entry33,
  "scheduled.usage.reconcilePolicySeeds": entry34,
  "statement.caseLaw.backgroundReplayProbe": entry35,
  "statement.caseLaw.courtCatalogPage": entry36,
  "statement.caseLaw.coverageSources": entry37,
  "statement.caseLaw.decisionResolutionSnapshot": entry38,
  "statement.caseLaw.euCompletionPage": entry39,
  "statement.caseLaw.quoteRecord": entry40,
  "statement.caseLaw.servableCandidateRevisions": entry41,
  "statement.documents.searchHits": entry42,
  "statement.legislation.candidateRows": entry43,
  "statement.legislation.citedKeys": entry44,
  "statement.legislation.sitemapSnapshot": entry45,
  "statement.timeEntries.approvalQueueCount": entry46,
  "statement.timeEntries.approvalQueuePage": entry47,
} as const;
