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
import entry13 from "./legalHolds.finishAccountDeletions.hourly";
import entry14 from "./legalHolds.finishMatterDeletions.hourly";
import entry15 from "./legislation.backfillExpressionIds.fiveMinute";
import entry16 from "./library.recountUsage.minute";
import entry17 from "./owedWork.run.minute";
import entry18 from "./referenceRates.refresh.sixHourly";
import entry19 from "./requests.sweepReceipts.hourly";
import entry20 from "./sharepoint.reconcileWriteRuns.fiveMinute";
import entry21 from "./sharepoint.syncPoll.everyFiveMinutes";
import entry22 from "./skillBlindTests.reconcileQueuedRuns.fiveMinute";
import entry23 from "./skillBlindTests.sweepExpired.hourly";
import entry24 from "./softLaw.sync.daily";
import entry25 from "./usage.eraseHostedCustomers.minute";
import entry26 from "./usage.reconcilePolicySeeds.hourly";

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
  "legalHolds.finishAccountDeletions.hourly": entry13,
  "legalHolds.finishMatterDeletions.hourly": entry14,
  "legislation.backfillExpressionIds.fiveMinute": entry15,
  "library.recountUsage.minute": entry16,
  "owedWork.run.minute": entry17,
  "referenceRates.refresh.sixHourly": entry18,
  "requests.sweepReceipts.hourly": entry19,
  "sharepoint.reconcileWriteRuns.fiveMinute": entry20,
  "sharepoint.syncPoll.everyFiveMinutes": entry21,
  "skillBlindTests.reconcileQueuedRuns.fiveMinute": entry22,
  "skillBlindTests.sweepExpired.hourly": entry23,
  "softLaw.sync.daily": entry24,
  "usage.eraseHostedCustomers.minute": entry25,
  "usage.reconcilePolicySeeds.hourly": entry26,
} as const;
