import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";
import {
  isLegislationDocumentStatus,
  isLegislationWindowStatus,
  LEGISLATION_DOCUMENT_STATUSES,
} from "@stll/api-contract/legislation-status";
import { parsePlainDate, Temporal } from "@stll/time";

import type { TranslationKey } from "@/i18n/types";

const STATUTE_DISPLAY_STATUSES = [
  ...LEGISLATION_DOCUMENT_STATUSES,
  "future",
] as const;
export type StatuteDisplayStatus = (typeof STATUTE_DISPLAY_STATUSES)[number];

/**
 * Total over the shared lifecycle contract: a status added to the corpus
 * fails this map until it has a label, rather than reaching the reader as
 * machine text.
 */
export const STATUTE_STATUS_LABEL_KEYS = {
  current: "statutes.status.current",
  draft: "statutes.status.draft",
  future: "statutes.status.future",
  historical: "statutes.status.historical",
  repealed: "statutes.status.repealed",
  unknown: "statutes.status.unknown",
} as const satisfies Record<StatuteDisplayStatus, TranslationKey>;

type StatuteTemporalStatusOptions = {
  status: string;
  today?: string | undefined;
  validFrom: string | null;
};

/**
 * Lifecycle status describes the consolidation in the corpus; `future` is
 * temporal presentation derived from its validity window. Keeping the two
 * separate avoids persisting a state that changes merely because today did.
 */
export const resolveStatuteTemporalStatus = ({
  status,
  today = Temporal.Now.plainDateISO(Temporal.Now.timeZoneId()).toString(),
  validFrom,
}: StatuteTemporalStatusOptions): StatuteDisplayStatus | null => {
  if (!isLegislationDocumentStatus(status)) {
    return null;
  }

  // A publisher's statement (repealed, draft) and an unproved status hold
  // whatever the dates say.
  if (!isLegislationWindowStatus(status)) {
    return status;
  }

  const from = validFrom === null ? null : parsePlainDate(validFrom);
  const currentDay = parsePlainDate(today);
  if (
    from !== null &&
    currentDay !== null &&
    Temporal.PlainDate.compare(from, currentDay) > 0
  ) {
    return "future";
  }

  return status;
};

/** A later opening can order versions without promising that one will take effect. */
export const resolveStatuteDisplayStatus = ({
  end,
  ...version
}: StatuteTemporalStatusOptions & { end: LegislationWindowEnd }) => {
  const status = resolveStatuteTemporalStatus(version);
  return status === "future" && end.type === "stated-until"
    ? "unknown"
    : status;
};
