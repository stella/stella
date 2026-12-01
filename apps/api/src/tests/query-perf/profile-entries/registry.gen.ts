import entry0 from "./request.caseLaw.listDecisions";
import entry1 from "./request.caseLaw.searchCaseLawTool";
import entry2 from "./request.caseLaw.searchDecisions";
import entry3 from "./scheduled.agentSkills.cleanOriginalObjects";
import entry4 from "./scheduled.caseLaw.backfillProvisionState";
import entry5 from "./scheduled.caseLaw.redactionTombstones.v3";
import entry6 from "./scheduled.caseLaw.refreshCoverage";
import entry7 from "./scheduled.caseLaw.refreshSitemapShards";
import entry8 from "./scheduled.caseLaw.reportFreshness";
import entry9 from "./scheduled.chat.sendLimitReminders";
import entry10 from "./scheduled.chat.sweepCommandReceipts";
import entry11 from "./scheduled.dataExports.maintain";
import entry12 from "./scheduled.dictation.deleteKeptTranscripts";
import entry13 from "./scheduled.legislation.backfillExpressionIds";
import entry14 from "./scheduled.requests.sweepReceipts";
import entry15 from "./scheduled.softLaw.sync";
import entry16 from "./scheduled.usage.eraseHostedCustomers";
import entry17 from "./statement.caseLaw.backgroundReplayProbe";
import entry18 from "./statement.caseLaw.courtCatalogPage";
import entry19 from "./statement.caseLaw.coverageSources";
import entry20 from "./statement.caseLaw.euCompletionPage";
import entry21 from "./statement.caseLaw.quoteRecord";
import entry22 from "./statement.caseLaw.servableCandidateRevisions";
import entry23 from "./statement.documents.searchHits";
import entry24 from "./statement.legislation.candidateRows";

export default {
  "request.caseLaw.listDecisions": entry0,
  "request.caseLaw.searchCaseLawTool": entry1,
  "request.caseLaw.searchDecisions": entry2,
  "scheduled.agentSkills.cleanOriginalObjects": entry3,
  "scheduled.caseLaw.backfillProvisionState": entry4,
  "scheduled.caseLaw.redactionTombstones.v3": entry5,
  "scheduled.caseLaw.refreshCoverage": entry6,
  "scheduled.caseLaw.refreshSitemapShards": entry7,
  "scheduled.caseLaw.reportFreshness": entry8,
  "scheduled.chat.sendLimitReminders": entry9,
  "scheduled.chat.sweepCommandReceipts": entry10,
  "scheduled.dataExports.maintain": entry11,
  "scheduled.dictation.deleteKeptTranscripts": entry12,
  "scheduled.legislation.backfillExpressionIds": entry13,
  "scheduled.requests.sweepReceipts": entry14,
  "scheduled.softLaw.sync": entry15,
  "scheduled.usage.eraseHostedCustomers": entry16,
  "statement.caseLaw.backgroundReplayProbe": entry17,
  "statement.caseLaw.courtCatalogPage": entry18,
  "statement.caseLaw.coverageSources": entry19,
  "statement.caseLaw.euCompletionPage": entry20,
  "statement.caseLaw.quoteRecord": entry21,
  "statement.caseLaw.servableCandidateRevisions": entry22,
  "statement.documents.searchHits": entry23,
  "statement.legislation.candidateRows": entry24,
} as const;
