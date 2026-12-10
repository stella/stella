import entry0 from "./agentSkills.cleanOriginalObjects.oneMinute";
import entry1 from "./caseLaw.backfillProvisionState.minutely";
import entry2 from "./caseLaw.backfillRedactionTombstones.v3";
import entry3 from "./caseLaw.refreshCoverage.fiveMinute";
import entry4 from "./caseLaw.refreshSitemapShards.hourly";
import entry5 from "./caseLaw.reportFreshness.fiveMinute";
import entry6 from "./chat.sendLimitReminders.minute";
import entry7 from "./chat.sweepCommandReceipts.tenMinute";
import entry8 from "./dataExports.maintain.fiveMinute";
import entry9 from "./dictation.deleteKeptTranscripts.minute";
import entry10 from "./legislation.backfillExpressionIds.fiveMinute";
import entry11 from "./library.recountUsage.minute";
import entry12 from "./referenceRates.refresh.sixHourly";
import entry13 from "./requests.sweepReceipts.hourly";
import entry14 from "./sharepoint.syncPoll.everyFiveMinutes";
import entry15 from "./softLaw.sync.daily";
import entry16 from "./usage.eraseHostedCustomers.minute";
import entry17 from "./usage.reconcilePolicySeeds.hourly";

export default {
  "agentSkills.cleanOriginalObjects.oneMinute": entry0,
  "caseLaw.backfillProvisionState.minutely": entry1,
  "caseLaw.backfillRedactionTombstones.v3": entry2,
  "caseLaw.refreshCoverage.fiveMinute": entry3,
  "caseLaw.refreshSitemapShards.hourly": entry4,
  "caseLaw.reportFreshness.fiveMinute": entry5,
  "chat.sendLimitReminders.minute": entry6,
  "chat.sweepCommandReceipts.tenMinute": entry7,
  "dataExports.maintain.fiveMinute": entry8,
  "dictation.deleteKeptTranscripts.minute": entry9,
  "legislation.backfillExpressionIds.fiveMinute": entry10,
  "library.recountUsage.minute": entry11,
  "referenceRates.refresh.sixHourly": entry12,
  "requests.sweepReceipts.hourly": entry13,
  "sharepoint.syncPoll.everyFiveMinutes": entry14,
  "softLaw.sync.daily": entry15,
  "usage.eraseHostedCustomers.minute": entry16,
  "usage.reconcilePolicySeeds.hourly": entry17,
} as const;
