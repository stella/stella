import entry0 from "./agentSkills.cleanOriginalObjects.oneMinute";
import entry1 from "./agentSkills.watchLawChanges.minutely";
import entry2 from "./caseLaw.backfillProvisionState.minutely";
import entry3 from "./caseLaw.backfillRedactionTombstones.v3";
import entry4 from "./caseLaw.refreshCoverage.fiveMinute";
import entry5 from "./caseLaw.refreshSitemapShards.hourly";
import entry6 from "./caseLaw.reportFreshness.fiveMinute";
import entry7 from "./chat.sendLimitReminders.minute";
import entry8 from "./chat.sweepCommandReceipts.tenMinute";
import entry9 from "./chat.sweepSubagentRuns.tenMinute";
import entry10 from "./contacts.sweepExtractionUploads.hourly";
import entry11 from "./dataExports.maintain.fiveMinute";
import entry12 from "./dictation.deleteKeptTranscripts.minute";
import entry13 from "./legalHolds.finishMatterDeletions.hourly";
import entry14 from "./legislation.backfillExpressionIds.fiveMinute";
import entry15 from "./library.recountUsage.minute";
import entry16 from "./referenceRates.refresh.sixHourly";
import entry17 from "./requests.sweepReceipts.hourly";
import entry18 from "./sharepoint.syncPoll.everyFiveMinutes";
import entry19 from "./skillBlindTests.reconcileQueuedRuns.fiveMinute";
import entry20 from "./skillBlindTests.sweepExpired.hourly";
import entry21 from "./softLaw.sync.daily";
import entry22 from "./usage.eraseHostedCustomers.minute";
import entry23 from "./usage.reconcilePolicySeeds.hourly";

export default {
  "agentSkills.cleanOriginalObjects.oneMinute": entry0,
  "agentSkills.watchLawChanges.minutely": entry1,
  "caseLaw.backfillProvisionState.minutely": entry2,
  "caseLaw.backfillRedactionTombstones.v3": entry3,
  "caseLaw.refreshCoverage.fiveMinute": entry4,
  "caseLaw.refreshSitemapShards.hourly": entry5,
  "caseLaw.reportFreshness.fiveMinute": entry6,
  "chat.sendLimitReminders.minute": entry7,
  "chat.sweepCommandReceipts.tenMinute": entry8,
  "chat.sweepSubagentRuns.tenMinute": entry9,
  "contacts.sweepExtractionUploads.hourly": entry10,
  "dataExports.maintain.fiveMinute": entry11,
  "dictation.deleteKeptTranscripts.minute": entry12,
  "legalHolds.finishMatterDeletions.hourly": entry13,
  "legislation.backfillExpressionIds.fiveMinute": entry14,
  "library.recountUsage.minute": entry15,
  "referenceRates.refresh.sixHourly": entry16,
  "requests.sweepReceipts.hourly": entry17,
  "sharepoint.syncPoll.everyFiveMinutes": entry18,
  "skillBlindTests.reconcileQueuedRuns.fiveMinute": entry19,
  "skillBlindTests.sweepExpired.hourly": entry20,
  "softLaw.sync.daily": entry21,
  "usage.eraseHostedCustomers.minute": entry22,
  "usage.reconcilePolicySeeds.hourly": entry23,
} as const;
