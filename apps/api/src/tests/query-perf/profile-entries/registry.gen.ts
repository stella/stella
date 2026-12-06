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
import entry19 from "./scheduled.requests.sweepReceipts";
import entry20 from "./scheduled.softLaw.sync";
import entry21 from "./scheduled.usage.eraseHostedCustomers";
import entry22 from "./statement.caseLaw.backgroundReplayProbe";
import entry23 from "./statement.caseLaw.courtCatalogPage";
import entry24 from "./statement.caseLaw.coverageSources";
import entry25 from "./statement.caseLaw.euCompletionPage";
import entry26 from "./statement.caseLaw.quoteRecord";
import entry27 from "./statement.caseLaw.servableCandidateRevisions";
import entry28 from "./statement.documents.searchHits";
import entry29 from "./statement.legislation.candidateRows";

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
  "scheduled.requests.sweepReceipts": entry19,
  "scheduled.softLaw.sync": entry20,
  "scheduled.usage.eraseHostedCustomers": entry21,
  "statement.caseLaw.backgroundReplayProbe": entry22,
  "statement.caseLaw.courtCatalogPage": entry23,
  "statement.caseLaw.coverageSources": entry24,
  "statement.caseLaw.euCompletionPage": entry25,
  "statement.caseLaw.quoteRecord": entry26,
  "statement.caseLaw.servableCandidateRevisions": entry27,
  "statement.documents.searchHits": entry28,
  "statement.legislation.candidateRows": entry29,
} as const;
