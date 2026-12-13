import entry0 from "./request.caseLaw.browseCalendar";
import entry1 from "./request.caseLaw.browseCourts";
import entry2 from "./request.caseLaw.latestDecisions";
import entry3 from "./request.caseLaw.listDecisions";
import entry4 from "./request.caseLaw.searchCaseLawTool";
import entry5 from "./request.caseLaw.searchDecisionFacets";
import entry6 from "./request.caseLaw.searchDecisions";
import entry7 from "./scheduled.agentSkills.cleanOriginalObjects";
import entry8 from "./scheduled.caseLaw.backfillProvisionState";
import entry9 from "./scheduled.caseLaw.redactionTombstones.v3";
import entry10 from "./scheduled.caseLaw.refreshCoverage";
import entry11 from "./scheduled.caseLaw.refreshSitemapShards";
import entry12 from "./scheduled.caseLaw.reportFreshness";
import entry13 from "./scheduled.chat.sendLimitReminders";
import entry14 from "./scheduled.chat.sweepCommandReceipts";
import entry15 from "./scheduled.dataExports.maintain";
import entry16 from "./scheduled.dictation.deleteKeptTranscripts";
import entry17 from "./scheduled.legislation.backfillExpressionIds";
import entry18 from "./scheduled.library.recountUsage";
import entry19 from "./scheduled.referenceRates.refresh";
import entry20 from "./scheduled.requests.sweepReceipts";
import entry21 from "./scheduled.sharepoint.syncPoll";
import entry22 from "./scheduled.softLaw.sync";
import entry23 from "./scheduled.usage.eraseHostedCustomers";
import entry24 from "./scheduled.usage.reconcilePolicySeeds";
import entry25 from "./statement.caseLaw.backgroundReplayProbe";
import entry26 from "./statement.caseLaw.courtCatalogPage";
import entry27 from "./statement.caseLaw.coverageSources";
import entry28 from "./statement.caseLaw.decisionResolutionSnapshot";
import entry29 from "./statement.caseLaw.euCompletionPage";
import entry30 from "./statement.caseLaw.quoteRecord";
import entry31 from "./statement.caseLaw.servableCandidateRevisions";
import entry32 from "./statement.documents.searchHits";
import entry33 from "./statement.legislation.candidateRows";
import entry34 from "./statement.legislation.sitemapSnapshot";

export default {
  "request.caseLaw.browseCalendar": entry0,
  "request.caseLaw.browseCourts": entry1,
  "request.caseLaw.latestDecisions": entry2,
  "request.caseLaw.listDecisions": entry3,
  "request.caseLaw.searchCaseLawTool": entry4,
  "request.caseLaw.searchDecisionFacets": entry5,
  "request.caseLaw.searchDecisions": entry6,
  "scheduled.agentSkills.cleanOriginalObjects": entry7,
  "scheduled.caseLaw.backfillProvisionState": entry8,
  "scheduled.caseLaw.redactionTombstones.v3": entry9,
  "scheduled.caseLaw.refreshCoverage": entry10,
  "scheduled.caseLaw.refreshSitemapShards": entry11,
  "scheduled.caseLaw.reportFreshness": entry12,
  "scheduled.chat.sendLimitReminders": entry13,
  "scheduled.chat.sweepCommandReceipts": entry14,
  "scheduled.dataExports.maintain": entry15,
  "scheduled.dictation.deleteKeptTranscripts": entry16,
  "scheduled.legislation.backfillExpressionIds": entry17,
  "scheduled.library.recountUsage": entry18,
  "scheduled.referenceRates.refresh": entry19,
  "scheduled.requests.sweepReceipts": entry20,
  "scheduled.sharepoint.syncPoll": entry21,
  "scheduled.softLaw.sync": entry22,
  "scheduled.usage.eraseHostedCustomers": entry23,
  "scheduled.usage.reconcilePolicySeeds": entry24,
  "statement.caseLaw.backgroundReplayProbe": entry25,
  "statement.caseLaw.courtCatalogPage": entry26,
  "statement.caseLaw.coverageSources": entry27,
  "statement.caseLaw.decisionResolutionSnapshot": entry28,
  "statement.caseLaw.euCompletionPage": entry29,
  "statement.caseLaw.quoteRecord": entry30,
  "statement.caseLaw.servableCandidateRevisions": entry31,
  "statement.documents.searchHits": entry32,
  "statement.legislation.candidateRows": entry33,
  "statement.legislation.sitemapSnapshot": entry34,
} as const;
