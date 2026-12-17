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
import entry16 from "./scheduled.dataExports.maintain";
import entry17 from "./scheduled.dictation.deleteKeptTranscripts";
import entry18 from "./scheduled.legislation.backfillExpressionIds";
import entry19 from "./scheduled.library.recountUsage";
import entry20 from "./scheduled.referenceRates.refresh";
import entry21 from "./scheduled.requests.sweepReceipts";
import entry22 from "./scheduled.sharepoint.syncPoll";
import entry23 from "./scheduled.softLaw.sync";
import entry24 from "./scheduled.usage.eraseHostedCustomers";
import entry25 from "./scheduled.usage.reconcilePolicySeeds";
import entry26 from "./statement.caseLaw.backgroundReplayProbe";
import entry27 from "./statement.caseLaw.courtCatalogPage";
import entry28 from "./statement.caseLaw.coverageSources";
import entry29 from "./statement.caseLaw.decisionResolutionSnapshot";
import entry30 from "./statement.caseLaw.euCompletionPage";
import entry31 from "./statement.caseLaw.quoteRecord";
import entry32 from "./statement.caseLaw.servableCandidateRevisions";
import entry33 from "./statement.documents.searchHits";
import entry34 from "./statement.legislation.candidateRows";
import entry35 from "./statement.legislation.sitemapSnapshot";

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
  "scheduled.dataExports.maintain": entry16,
  "scheduled.dictation.deleteKeptTranscripts": entry17,
  "scheduled.legislation.backfillExpressionIds": entry18,
  "scheduled.library.recountUsage": entry19,
  "scheduled.referenceRates.refresh": entry20,
  "scheduled.requests.sweepReceipts": entry21,
  "scheduled.sharepoint.syncPoll": entry22,
  "scheduled.softLaw.sync": entry23,
  "scheduled.usage.eraseHostedCustomers": entry24,
  "scheduled.usage.reconcilePolicySeeds": entry25,
  "statement.caseLaw.backgroundReplayProbe": entry26,
  "statement.caseLaw.courtCatalogPage": entry27,
  "statement.caseLaw.coverageSources": entry28,
  "statement.caseLaw.decisionResolutionSnapshot": entry29,
  "statement.caseLaw.euCompletionPage": entry30,
  "statement.caseLaw.quoteRecord": entry31,
  "statement.caseLaw.servableCandidateRevisions": entry32,
  "statement.documents.searchHits": entry33,
  "statement.legislation.candidateRows": entry34,
  "statement.legislation.sitemapSnapshot": entry35,
} as const;
