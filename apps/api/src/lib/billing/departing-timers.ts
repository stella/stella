import { panic } from "better-result";
import { and, eq, isNull } from "drizzle-orm";

import { roundToBillingIncrement } from "@stll/api-contract/billing";
import { Temporal } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import {
  BILLING_STATUS,
  sellerProfiles,
  TIME_ENTRY_SOURCE,
  timeTimers,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import {
  getTimePeriodLockError,
  TIME_POLICY_COLUMNS,
  toTimePolicy,
} from "@/api/lib/billing-time";
import type { TimePolicy } from "@/api/lib/billing-time";
import { DEPARTING_TIMER_TEXT } from "@/api/lib/billing/departing-timer-text";
import { invoiceLanguageForSeller } from "@/api/lib/billing/invoice-prefill";
import { resolveRatesInTransaction } from "@/api/lib/billing/rates";
import {
  insertPreparedInternalTimeEntry,
  insertPreparedTimeEntry,
} from "@/api/lib/billing/time-entry-insert";
import {
  consumeTimer,
  ownedTimers,
  timerSeconds,
} from "@/api/lib/billing/time-timers";
import type { TimerOwner } from "@/api/lib/billing/time-timers";
import type { SafeId } from "@/api/lib/branded-types";
import { readLeading } from "@/api/lib/db/read-bounded";
import { formatTodayInTimeZone } from "@/api/lib/timezone";

const TIMER_BATCH_SIZE = 100;

/** Nobody is left to submit the entries, so they wait for approval at once. */
const DEPARTING_TIME_STATUS = BILLING_STATUS.SUBMITTED;

/** For a person without a time zone, or with one that no longer exists. */
const FALLBACK_TIMEZONE = "UTC";

/**
 * The person's timers whose time is in no entry yet. A timer that runs on an
 * entry of its own (`legacy_time_entry_id`) is not one of them.
 */
export const unrecordedTimers = (owner: TimerOwner) =>
  and(ownedTimers(owner), isNull(timeTimers.legacyTimeEntryId));

/**
 * The time policy, which the departure holds, and the language the
 * organization bills in: who reads the entry next bills it.
 */
const readBillingSettings = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const settings = await tx.query.organizationSettings.findFirst({
    where: { organizationId: { eq: organizationId } },
    columns: { ...TIME_POLICY_COLUMNS, invoiceLanguage: true },
  });
  const policy = toTimePolicy(settings);
  if (settings?.invoiceLanguage) {
    return { policy, language: settings.invoiceLanguage };
  }
  const [seller] = await tx
    .select({ country: sellerProfiles.country, vatId: sellerProfiles.vatId })
    .from(sellerProfiles)
    .where(
      and(
        eq(sellerProfiles.organizationId, organizationId),
        eq(sellerProfiles.isDefault, true),
        isNull(sellerProfiles.archivedAt),
      ),
    )
    .limit(1);
  return { policy, language: invoiceLanguageForSeller(seller ?? null) };
};

/**
 * The day of the work and the zone it is a day in. The entry keeps that zone:
 * its approval reads the day in it, so an unknown one would refuse for good.
 */
const workedDayOf = (startedAt: Date, storedZone: string | null) => {
  const day =
    storedZone === null
      ? null
      : formatTodayInTimeZone({ timezoneId: storedZone, now: startedAt });
  return storedZone !== null && day?.isOk()
    ? { timezoneId: storedZone, workedOn: day.value }
    : {
        timezoneId: FALLBACK_TIMEZONE,
        workedOn: formatTodayInTimeZone({
          timezoneId: FALLBACK_TIMEZONE,
          now: startedAt,
        }).unwrap("The fallback time zone names a day for every timer start"),
      };
};

/** The day itself, or the first one after the locked months. */
const openDayFor = (policy: TimePolicy, workedOn: string) =>
  policy.timeLockedThroughMonth === null ||
  getTimePeriodLockError(policy, workedOn) === null
    ? workedOn
    : Temporal.PlainDate.from(policy.timeLockedThroughMonth)
        .add({ days: 1 })
        .toString();

type EntryNarrativeOptions = {
  description: string | null;
  language: Awaited<ReturnType<typeof readBillingSettings>>["language"];
  /** The day of the work where the entry stands on another one. */
  movedFrom: string | null;
};

const entryNarrative = ({
  description,
  language,
  movedFrom,
}: EntryNarrativeOptions) => {
  const text =
    description?.trim() || DEPARTING_TIMER_TEXT[language].recordedTime;
  if (movedFrom === null) {
    return text;
  }
  // Day first in English, as the invoice prints its own dates.
  const locale = language === "en" ? "en-GB" : language;
  const workedOn = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(`${movedFrom}T00:00:00Z`));
  return `${text}\n${DEPARTING_TIMER_TEXT[language].dateWorked(workedOn)}`;
};

type RecordDepartingTimersOptions = {
  tx: Transaction;
  owner: TimerOwner;
  now: Date;
  /** Why the timers end, for the audit. */
  cause: string;
  recordAuditEvent: AuditRecorder;
};

/**
 * Turns the unrecorded timers of a person who leaves the organization into
 * submitted time entries: they wait for the matter's lead, or for the owners
 * and admins where no approver can decide them; a billing cap counts them once
 * approved. The caller holds the time policy, the timer owner's lock and the
 * matters of the timers, taken in that order. Nothing about the entry may stop
 * the departure: a locked month moves it to the first open day and says so, a
 * missing text or rate has its default, and the entry limits do not apply.
 * Each timer is consumed with its entry, so a repeated departure finds none.
 */
export const recordDepartingTimers = async ({
  tx,
  owner,
  now,
  cause,
  recordAuditEvent,
}: RecordDepartingTimersOptions): Promise<void> => {
  const nextTimers = async () =>
    await readLeading(
      tx
        .select()
        .from(timeTimers)
        .where(unrecordedTimers(owner))
        .orderBy(timeTimers.id),
      TIMER_BATCH_SIZE,
    );
  let timers = await nextTimers();
  if (timers.length === 0) {
    return;
  }
  const { organizationId, userId } = owner;
  const { policy, language } = await readBillingSettings(tx, organizationId);
  const [person] = await tx
    .select({ timezoneId: user.timezoneId })
    .from(user)
    .innerJoin(
      member,
      and(
        eq(member.userId, user.id),
        eq(member.organizationId, organizationId),
      ),
    )
    .where(eq(user.id, userId))
    .limit(1);

  while (timers.length > 0) {
    for (const timer of timers) {
      const { workspaceId } = timer;
      const { timezoneId, workedOn } = workedDayOf(
        timer.startedAt,
        person?.timezoneId ?? null,
      );
      const dateWorked = openDayFor(policy, workedOn);
      const moved = dateWorked !== workedOn;
      const work = {
        dateWorked,
        timezoneId,
        durationMinutes: Math.max(1, Math.round(timerSeconds(timer, now) / 60)),
        narrative: entryNarrative({
          description: timer.description,
          language,
          movedFrom: moved ? workedOn : null,
        }),
        narrativeLanguage: null,
      };
      let entry: { id: SafeId<"timeEntry"> };
      if (workspaceId === null) {
        // db-await-in-loop: one entry and one receipt per timer the person left
        entry = await insertPreparedInternalTimeEntry({
          tx,
          ...owner,
          prepared: work,
          source: TIME_ENTRY_SOURCE.TIMER,
          status: DEPARTING_TIME_STATUS,
          recordAuditEvent,
        });
      } else {
        // db-await-in-loop: the rate depends on the timer's matter and day
        const rates = await resolveRatesInTransaction({
          tx,
          workspaceId,
          lookups: [{ dateWorked: workedOn, userId, activityCode: null }],
        });
        const rate = rates.values().next().value;
        // db-await-in-loop: one entry and one receipt per timer the person left
        entry = await insertPreparedTimeEntry({
          tx,
          ...owner,
          workspaceId,
          source: TIME_ENTRY_SOURCE.TIMER,
          status: DEPARTING_TIME_STATUS,
          prepared: {
            ...work,
            workItemId: null,
            billedMinutes: roundToBillingIncrement(
              work.durationMinutes,
              policy.timeMinimumUnitMinutes,
            ),
            rateAtEntry: rate?.hourlyRate ?? 0,
            currency: rate?.currency ?? UNPRICED_TIME_ENTRY_CURRENCY,
            billable: rate !== undefined,
            noCharge: false,
            invoiceNarrative: null,
            taskCode: null,
            activityCode: null,
          },
          recordAuditEvent,
        });
      }
      // db-await-in-loop: the receipt names the entry just written
      const consumed = await consumeTimer({
        tx,
        owner,
        timer,
        entryId: entry.id,
        recordAuditEvent,
        metadata: { cause, ...(moved && { workedOn, recordedOn: dateWorked }) },
      });
      if (!consumed) {
        panic("A departing timer changed under its owner's lock");
      }
    }
    // The next batch; the timers of this one are gone.
    timers = await nextTimers();
  }
};
