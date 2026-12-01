import entry0 from "./request.caseLaw.browseCalendar";
import entry1 from "./request.caseLaw.browseCourts";
import entry2 from "./request.caseLaw.latestDecisions";
import entry3 from "./request.caseLaw.listDecisions";
import entry4 from "./request.caseLaw.searchCaseLawTool";
import entry5 from "./request.caseLaw.searchDecisions";
import entry6 from "./scheduled.agentSkills.cleanOriginalObjects";
import entry7 from "./scheduled.caseLaw.backfillProvisionState";
import entry8 from "./scheduled.caseLaw.redactionTombstones.v3";
import entry9 from "./scheduled.caseLaw.refreshCoverage";
import entry10 from "./scheduled.caseLaw.refreshSitemapShards";
import entry11 from "./scheduled.caseLaw.reportFreshness";
import entry12 from "./scheduled.chat.sendLimitReminders";
import entry13 from "./scheduled.chat.sweepCommandReceipts";
import entry14 from "./scheduled.dataExports.maintain";
import entry15 from "./scheduled.dictation.deleteKeptTranscripts";
import entry16 from "./scheduled.legislation.backfillExpressionIds";
import entry17 from "./scheduled.requests.sweepReceipts";
import entry18 from "./scheduled.softLaw.sync";
import entry19 from "./scheduled.usage.eraseHostedCustomers";
import entry20 from "./statement.caseLaw.backgroundReplayProbe";
import entry21 from "./statement.caseLaw.courtCatalogPage";
import entry22 from "./statement.caseLaw.coverageSources";
import entry23 from "./statement.caseLaw.euCompletionPage";
import entry24 from "./statement.caseLaw.quoteRecord";
import entry25 from "./statement.caseLaw.servableCandidateRevisions";
import entry26 from "./statement.documents.searchHits";
import entry27 from "./statement.legislation.candidateRows";

export default {
  "request.caseLaw.browseCalendar": entry0,
  "request.caseLaw.browseCourts": entry1,
  "request.caseLaw.latestDecisions": entry2,
  "request.caseLaw.listDecisions": entry3,
  "request.caseLaw.searchCaseLawTool": entry4,
  "request.caseLaw.searchDecisions": entry5,
  "scheduled.agentSkills.cleanOriginalObjects": entry6,
  "scheduled.caseLaw.backfillProvisionState": entry7,
  "scheduled.caseLaw.redactionTombstones.v3": entry8,
  "scheduled.caseLaw.refreshCoverage": entry9,
  "scheduled.caseLaw.refreshSitemapShards": entry10,
  "scheduled.caseLaw.reportFreshness": entry11,
  "scheduled.chat.sendLimitReminders": entry12,
  "scheduled.chat.sweepCommandReceipts": entry13,
  "scheduled.dataExports.maintain": entry14,
  "scheduled.dictation.deleteKeptTranscripts": entry15,
  "scheduled.legislation.backfillExpressionIds": entry16,
  "scheduled.requests.sweepReceipts": entry17,
  "scheduled.softLaw.sync": entry18,
  "scheduled.usage.eraseHostedCustomers": entry19,
  "statement.caseLaw.backgroundReplayProbe": entry20,
  "statement.caseLaw.courtCatalogPage": entry21,
  "statement.caseLaw.coverageSources": entry22,
  "statement.caseLaw.euCompletionPage": entry23,
  "statement.caseLaw.quoteRecord": entry24,
  "statement.caseLaw.servableCandidateRevisions": entry25,
  "statement.documents.searchHits": entry26,
  "statement.legislation.candidateRows": entry27,
} as const;
