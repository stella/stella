import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { DictationDetail } from "./DictationDetail";

/** Mirrors `CleanupPlace` in `dictation_local_cleanup.rs`, each with its
 *  label, in the order the menu lists them. */
const PLACE_LABELS = {
  automatic: "dictation.cleanupModel.automatic",
  computer: "agentSubscriptions.claudeCode.title",
  cloud: "dictation.cleanupPlace.cloud",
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

/** The next request follows the current choice, never the last fallback. */
export const cleanupRoute = (state: DictationCleanupRoute) => {
  if (
    state.cleanupComputerMiss === "notPermitted" ||
    state.cleanupComputerMiss === "serverUpdate"
  ) {
    return state.cleanupComputerMiss;
  }
  return state.cleanupComputerMiss === null && usesComputer(state)
    ? "claudeAndCloud"
    : "nowInCloud";
};

export const CleanupNotice = ({
  route,
}: {
  route: ReturnType<typeof cleanupRoute> | "modelCloud" | "appCloud";
}) => {
  const t = useTranslations("dictation.cleanupPlace");
  if (route === "notPermitted" || route === "serverUpdate") {
    return (
      <span className="text-muted-foreground block text-xs" role="note">
        {t(`reason.${route}`)}
      </span>
    );
  }
  return (
    <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <span
        aria-hidden="true"
        className="bg-warning size-1.5 shrink-0 rounded-full"
      />
      <DottedDetail
        detail={
          route === "claudeAndCloud"
            ? t("computerDescription")
            : t("cloudDescription")
        }
        title={t("title")}
      >
        {t(route)}
      </DottedDetail>
    </div>
  );
};

export const DictationCleanupPlaceRow = ({
  disabled,
  modelExplainsRoute,
  onChange,
  state,
}: {
  disabled: boolean;
  modelExplainsRoute: boolean;
  onChange: (place: DictationCleanupPlaceValue) => void;
  state: DictationCleanupPlaceState;
}) => {
  const t = useTranslations("dictation");
  const translate = useTranslations();
  const label = (value: DictationCleanupPlaceValue) =>
    translate(PLACE_LABELS[value]);
  const ids = settingsRowIds("dictation-cleanup-place");
  const note = fallbackNote(state);
  const route = cleanupRoute(state);
  const blocked = route === "notPermitted" || route === "serverUpdate";
  const descriptionId = blocked ? "dictation-place-notice" : ids.description;
  const showRoute = !disabled && !modelExplainsRoute && !blocked;
  const detail =
    route === "claudeAndCloud"
      ? t("cleanupPlace.computerDescription")
      : t("cleanupPlace.cloudDescription");
  return (
    <SettingsRow
      depth="nested"
      footer={
        (showRoute || note !== null) && (
          <div className="flex flex-col gap-1" id="dictation-place-notice">
            {showRoute && <CleanupNotice route={route} />}
            {note !== null && (
              <span className="text-muted-foreground block text-xs" role="note">
                {note.when === "lastInCloud" &&
                  `${t("cleanupPlace.lastInCloud")} `}
                {t(`cleanupPlace.reason.${note.reason}`)}
              </span>
            )}
          </div>
        )
      }
      disabled={disabled}
      id="dictation-cleanup-place"
      title={
        blocked ? (
          t("cleanupPlace.title")
        ) : (
          <DictationDetail
            title={t("cleanupPlace.title")}
            detail={detail}
            descriptionId={ids.description}
          />
        )
      }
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
          aria-describedby={
            blocked || note === null
              ? descriptionId
              : `${descriptionId} dictation-place-notice`
          }
          aria-labelledby={ids.label}
          className="w-44"
        >
          <SelectValue>
            {(value: unknown) => (isPlace(value) ? label(value) : null)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {PLACES.map((value) => (
            <SelectItem key={value} value={value}>
              {label(value)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};
