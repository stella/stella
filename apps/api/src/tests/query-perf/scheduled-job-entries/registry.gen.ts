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
import entry10 from "./dataExports.maintain.fiveMinute";
import entry11 from "./dictation.deleteKeptTranscripts.minute";
import entry12 from "./legalHolds.finishMatterDeletions.hourly";
import entry13 from "./legislation.backfillExpressionIds.fiveMinute";
import entry14 from "./library.recountUsage.minute";
import entry15 from "./referenceRates.refresh.sixHourly";
import entry16 from "./requests.sweepReceipts.hourly";
import entry17 from "./sharepoint.syncPoll.everyFiveMinutes";
import entry18 from "./skillBlindTests.reconcileQueuedRuns.fiveMinute";
import entry19 from "./skillBlindTests.sweepExpired.hourly";
import entry20 from "./softLaw.sync.daily";
import entry21 from "./usage.eraseHostedCustomers.minute";
import entry22 from "./usage.reconcilePolicySeeds.hourly";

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
  "dataExports.maintain.fiveMinute": entry10,
  "dictation.deleteKeptTranscripts.minute": entry11,
  "legalHolds.finishMatterDeletions.hourly": entry12,
  "legislation.backfillExpressionIds.fiveMinute": entry13,
  "library.recountUsage.minute": entry14,
  "referenceRates.refresh.sixHourly": entry15,
  "requests.sweepReceipts.hourly": entry16,
  "sharepoint.syncPoll.everyFiveMinutes": entry17,
  "skillBlindTests.reconcileQueuedRuns.fiveMinute": entry18,
  "skillBlindTests.sweepExpired.hourly": entry19,
  "softLaw.sync.daily": entry20,
  "usage.eraseHostedCustomers.minute": entry21,
  "usage.reconcilePolicySeeds.hourly": entry22,
} as const;
