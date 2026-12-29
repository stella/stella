import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

/** Mirrors `CleanupPlace` in `dictation_local_cleanup.rs`, each with its
 *  label, in the order the menu lists them. */
const PLACE_LABELS = {
  automatic: "cleanupModel.automatic",
  computer: "cleanupPlace.computer",
  cloud: "cleanupPlace.cloud",
} as const;

type DictationCleanupPlaceValue = keyof typeof PLACE_LABELS;

const isPlace = (value: unknown): value is DictationCleanupPlaceValue =>
  typeof value === "string" && Object.hasOwn(PLACE_LABELS, value);

const PLACES = Object.keys(PLACE_LABELS).filter(isPlace);

/** Mirrors `LocalMiss` in `dictation_local_cleanup.rs`: each reason, and
 *  whether Settings can say it before a cleanup ran into it. The others only
 *  describe a cleanup that is over. */
const REASONS = {
  answerRefused: "past",
  failed: "standing",
  notConnected: "standing",
  notOffered: "standing",
  notPermitted: "standing",
  notReady: "past",
  serverUpdate: "standing",
  slower: "past",
  usageLimit: "standing",
} as const;

type DictationCleanupMiss = keyof typeof REASONS;

export type DictationCleanupPlaceState = {
  /** Where the speaker wants cleanup to run. */
  cleanupPlace: DictationCleanupPlaceValue;
  /** Why this computer cannot clean up now; null: it can. */
  cleanupComputerMiss: DictationCleanupMiss | null;
  /** Why the cloud wrote the last cleanup although the speaker chose this
   *  computer; null: it did not. */
  cleanupFallback: DictationCleanupMiss | null;
  cleanupModel: string | null;
};

/** What decides where the text of the next cleanup goes. */
export type DictationCleanupRoute = Omit<
  DictationCleanupPlaceState,
  "cleanupFallback"
>;

/** Whether a native snapshot says where the next cleanup goes. */
export const hasCleanupRoute = ({
  cleanupComputerMiss,
  cleanupModel,
  cleanupPlace,
}: Record<string, unknown>): boolean =>
  (cleanupComputerMiss === null ||
    (typeof cleanupComputerMiss === "string" &&
      Object.hasOwn(REASONS, cleanupComputerMiss))) &&
  (cleanupModel === null || typeof cleanupModel === "string") &&
  isPlace(cleanupPlace);

/** Offered to an account with local agents, and to anyone who chose this
 *  computer before, who must see that it no longer applies. */
export const offersCleanupPlace = ({
  cleanupComputerMiss,
  cleanupPlace,
}: DictationCleanupPlaceState): boolean =>
  (cleanupComputerMiss !== "notOffered" &&
    cleanupComputerMiss !== "notPermitted" &&
    cleanupComputerMiss !== "serverUpdate") ||
  cleanupPlace === "computer";

/** Whether the text may go to the speaker's own Claude account: the choice as
 *  the native side follows it. */
export const usesComputer = ({
  cleanupComputerMiss,
  cleanupModel,
  cleanupPlace,
}: DictationCleanupRoute): boolean => {
  switch (cleanupPlace) {
    case "automatic":
      return cleanupModel === null && cleanupComputerMiss === null;
    case "computer":
      return true;
    case "cloud":
      return false;
    default:
      cleanupPlace satisfies never;
      return panic("Unhandled cleanup place");
  }
};

type FallbackNote = {
  /** `nowhere`: the cloud does not clean up either. */
  when: "lastInCloud" | "nowInCloud" | "nowhere";
  reason: DictationCleanupMiss;
};

/** What keeps cleanup off the computer the speaker chose: a reason that still
 *  stands, or the one the last cleanup ran into. A standing reason that has
 *  gone since says nothing any more, except a usage limit, which Claude Code
 *  reports only when asked. */
const fallbackNote = ({
  cleanupComputerMiss: now,
  cleanupFallback: last,
  cleanupPlace,
}: DictationCleanupPlaceState): FallbackNote | null => {
  if (cleanupPlace !== "computer") {
    return null;
  }
  if (now === "notPermitted" || now === "serverUpdate") {
    return { reason: now, when: "nowhere" };
  }
  if (now !== null && REASONS[now] === "standing") {
    return { reason: now, when: "nowInCloud" };
  }
  if (
    last === null ||
    last === "notConnected" ||
    last === "notOffered" ||
    last === "notPermitted" ||
    last === "serverUpdate"
  ) {
    return null;
  }
  return { reason: last, when: "lastInCloud" };
};

/**
 * Where cleanup runs. The line under the title says where the text goes for
 * the choice as it stands, and below it, with this computer chosen, why
 * cleanup runs in the cloud instead.
 */
export const DictationCleanupPlaceRow = ({
  disabled,
  onChange,
  state,
}: {
  disabled: boolean;
  onChange: (place: DictationCleanupPlaceValue) => void;
  state: DictationCleanupPlaceState;
}) => {
  const t = useTranslations("dictation");
  const ids = settingsRowIds("dictation-cleanup-place");
  const note = fallbackNote(state);
  return (
    <SettingsRow
      depth="nested"
      description={
        <>
          {note?.when !== "nowhere" &&
            (usesComputer(state)
              ? t("cleanupPlace.computerDescription")
              : t("cleanupPlace.cloudDescription"))}
          {note !== null && (
            <span className="mt-1 block" role="note">
              {note.when === "nowhere"
                ? null
                : `${t(`cleanupPlace.${note.when}`)} `}
              {t(`cleanupPlace.reason.${note.reason}`)}
            </span>
          )}
        </>
      }
      disabled={disabled}
      id="dictation-cleanup-place"
      title={t("cleanupPlace.title")}
    >
      <Select
        disabled={disabled}
        onValueChange={(value) => {
          if (isPlace(value) && value !== state.cleanupPlace) {
            onChange(value);
          }
        }}
        value={state.cleanupPlace}
      >
        <SelectTrigger
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          className="w-44"
        >
          <SelectValue>
            {(value: unknown) =>
              isPlace(value) ? t(PLACE_LABELS[value]) : null
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {PLACES.map((value) => (
            <SelectItem key={value} value={value}>
              {t(PLACE_LABELS[value])}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};
