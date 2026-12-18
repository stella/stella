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
import entry12 from "./legislation.backfillExpressionIds.fiveMinute";
import entry13 from "./library.recountUsage.minute";
import entry14 from "./referenceRates.refresh.sixHourly";
import entry15 from "./requests.sweepReceipts.hourly";
import entry16 from "./sharepoint.syncPoll.everyFiveMinutes";
import entry17 from "./softLaw.sync.daily";
import entry18 from "./usage.eraseHostedCustomers.minute";
import entry19 from "./usage.reconcilePolicySeeds.hourly";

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
  "legislation.backfillExpressionIds.fiveMinute": entry12,
  "library.recountUsage.minute": entry13,
  "referenceRates.refresh.sixHourly": entry14,
  "requests.sweepReceipts.hourly": entry15,
  "sharepoint.syncPoll.everyFiveMinutes": entry16,
  "softLaw.sync.daily": entry17,
  "usage.eraseHostedCustomers.minute": entry18,
  "usage.reconcilePolicySeeds.hourly": entry19,
} as const;
