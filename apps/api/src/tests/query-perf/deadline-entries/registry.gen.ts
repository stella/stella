import entry0 from "./request.caseLaw.browseCalendar";
import entry1 from "./request.caseLaw.browseCourts";
import entry2 from "./request.caseLaw.latestDecisions";
import entry3 from "./request.caseLaw.listDecisions";
import entry4 from "./request.caseLaw.searchCaseLawTool";
import entry5 from "./request.caseLaw.searchDecisionFacets";
import entry6 from "./request.caseLaw.searchDecisions";
import entry7 from "./scheduled.agentSkills.cleanOriginalObjects";
import entry8 from "./scheduled.agentSkills.watchLawChanges";
import entry9 from "./scheduled.caseLaw.backfillProvisionState";
import entry10 from "./scheduled.caseLaw.redactionTombstones.v3";
import entry11 from "./scheduled.caseLaw.refreshCoverage";
import entry12 from "./scheduled.caseLaw.refreshSitemapShards";
import entry13 from "./scheduled.caseLaw.reportFreshness";
import entry14 from "./scheduled.chat.sendLimitReminders";
import entry15 from "./scheduled.chat.sweepCommandReceipts";
import entry16 from "./scheduled.chat.sweepSubagentRuns";
import entry17 from "./scheduled.dataExports.maintain";
import entry18 from "./scheduled.dictation.deleteKeptTranscripts";
import entry19 from "./scheduled.legislation.backfillExpressionIds";
import entry20 from "./scheduled.library.recountUsage";
import entry21 from "./scheduled.referenceRates.refresh";
import entry22 from "./scheduled.requests.sweepReceipts";
import entry23 from "./scheduled.sharepoint.syncPoll";
import entry24 from "./scheduled.softLaw.sync";
import entry25 from "./scheduled.usage.eraseHostedCustomers";
import entry26 from "./scheduled.usage.reconcilePolicySeeds";
import entry27 from "./statement.caseLaw.backgroundReplayProbe";
import entry28 from "./statement.caseLaw.courtCatalogPage";
import entry29 from "./statement.caseLaw.coverageSources";
import entry30 from "./statement.caseLaw.decisionResolutionSnapshot";
import entry31 from "./statement.caseLaw.euCompletionPage";
import entry32 from "./statement.caseLaw.quoteRecord";
import entry33 from "./statement.caseLaw.servableCandidateRevisions";
import entry34 from "./statement.documents.searchHits";
import entry35 from "./statement.legislation.candidateRows";
import entry36 from "./statement.legislation.sitemapSnapshot";

export default {
  "request.caseLaw.browseCalendar": entry0,
  "request.caseLaw.browseCourts": entry1,
  "request.caseLaw.latestDecisions": entry2,
  "request.caseLaw.listDecisions": entry3,
  "request.caseLaw.searchCaseLawTool": entry4,
  "request.caseLaw.searchDecisionFacets": entry5,
  "request.caseLaw.searchDecisions": entry6,
  "scheduled.agentSkills.cleanOriginalObjects": entry7,
  "scheduled.agentSkills.watchLawChanges": entry8,
  "scheduled.caseLaw.backfillProvisionState": entry9,
  "scheduled.caseLaw.redactionTombstones.v3": entry10,
  "scheduled.caseLaw.refreshCoverage": entry11,
  "scheduled.caseLaw.refreshSitemapShards": entry12,
  "scheduled.caseLaw.reportFreshness": entry13,
  "scheduled.chat.sendLimitReminders": entry14,
  "scheduled.chat.sweepCommandReceipts": entry15,
  "scheduled.chat.sweepSubagentRuns": entry16,
  "scheduled.dataExports.maintain": entry17,
  "scheduled.dictation.deleteKeptTranscripts": entry18,
  "scheduled.legislation.backfillExpressionIds": entry19,
  "scheduled.library.recountUsage": entry20,
  "scheduled.referenceRates.refresh": entry21,
  "scheduled.requests.sweepReceipts": entry22,
  "scheduled.sharepoint.syncPoll": entry23,
  "scheduled.softLaw.sync": entry24,
  "scheduled.usage.eraseHostedCustomers": entry25,
  "scheduled.usage.reconcilePolicySeeds": entry26,
  "statement.caseLaw.backgroundReplayProbe": entry27,
  "statement.caseLaw.courtCatalogPage": entry28,
  "statement.caseLaw.coverageSources": entry29,
  "statement.caseLaw.decisionResolutionSnapshot": entry30,
  "statement.caseLaw.euCompletionPage": entry31,
  "statement.caseLaw.quoteRecord": entry32,
  "statement.caseLaw.servableCandidateRevisions": entry33,
  "statement.documents.searchHits": entry34,
  "statement.legislation.candidateRows": entry35,
  "statement.legislation.sitemapSnapshot": entry36,
} as const;
