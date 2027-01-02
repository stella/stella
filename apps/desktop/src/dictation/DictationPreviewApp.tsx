import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import { Keycaps } from "../shared/Keycaps";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { DictationBubble } from "./DictationBubble";
import {
  chunkText,
  InlineKeycap,
  KEY_SENTINEL,
  renderKeyPlaceholder,
} from "./DictationKeycap";
import { DictationPreviewText } from "./DictationPreviewText";
import { DOT_SCOPE_PHASES, SILENT_DBFS } from "./dot-scope.logic";
import type { DotScopePhase } from "./dot-scope.logic";
import { FloatingDictationBar, roundedRegion } from "./FloatingDictationBar";
import type { PreviewRegions } from "./FloatingDictationBar";
import { isShownStage, STAGE_LABELS } from "./preview-stages";
import type { PreviewStage } from "./preview-stages";

/** Mirrors `CHANGED_EVENT` in `dictation_preview.rs`; payload-free. */
const PREVIEW_CHANGED_EVENT = "dictation-preview-changed";
/** Mirrors `LEVEL_EVENT` in `dictation_preview.rs`; scalar dBFS only. */
const PREVIEW_LEVEL_EVENT = "dictation-preview-level";

type PreviewAnchor = "top" | "bottom";

/** Mirrors `CancelPrompt` in `dictation_preview.rs`. */
const CANCEL_PROMPTS = {
  hidden: "hidden",
  pressAgain: "pressAgain",
} as const;

type CancelPrompt = keyof typeof CANCEL_PROMPTS;

/** Mirrors `SkipKey` in `dictation_cleanup_skip.rs`. */
const SKIP_KEYS = {
  notTaken: "notTaken",
  taken: "taken",
} as const;

type SkipKey = keyof typeof SKIP_KEYS;

/** Mirrors `SwitchFailure` in `dictation_preview.rs`. */
const SWITCH_FAILURES = {
  lidClosed: "lidClosed",
  microphone: "microphone",
} as const;

type SwitchFailure = keyof typeof SWITCH_FAILURES;

export type PreviewSnapshot = {
  id: number | null;
  floating: boolean;
  paused: boolean;
  icon: string | null;
  stage: PreviewStage;
  text: string;
  anchor: PreviewAnchor;
  /** The key named in the tap or hands-free instructions. */
  finishKey: string | null;
  noSoundDevice: string | null;
  /** Waiting for the first real sound of this recording, switch, or resume. */
  awaitingSound: boolean;
  /** stella AI does not answer at the moment; what was said waits for it. */
  cloudWaiting: boolean;
  menuOpen: boolean;
  switchFailure: SwitchFailure | null;
  activeChoice: string | null;
  /** A long dictation's first cancel asks for a second. */
  cancel: CancelPrompt;
  /** Whether Escape skips the cleanup that runs. */
  skipKey: SkipKey;
};

const HIDDEN: PreviewSnapshot = {
  id: null,
  floating: true,
  paused: false,
  icon: null,
  stage: "hidden",
  text: "",
  anchor: "top",
  finishKey: null,
  noSoundDevice: null,
  awaitingSound: false,
  cloudWaiting: false,
  menuOpen: false,
  switchFailure: null,
  activeChoice: null,
  cancel: CANCEL_PROMPTS.hidden,
  skipKey: SKIP_KEYS.notTaken,
};

const isPreviewStage = (value: unknown): value is PreviewStage =>
  value === "hidden" || value === "tapHint" || isShownStage(value);

const isCancelPrompt = (value: unknown): value is CancelPrompt =>
  Object.keys(CANCEL_PROMPTS).includes(String(value));

const isSkipKey = (value: unknown): value is SkipKey =>
  Object.keys(SKIP_KEYS).includes(String(value));

const isSwitchFailure = (value: unknown): value is SwitchFailure | null =>
  value === null ||
  (typeof value === "string" && Object.keys(SWITCH_FAILURES).includes(value));

const hasMicrophoneState = (value: object) =>
  "awaitingSound" in value &&
  typeof value.awaitingSound === "boolean" &&
  "cloudWaiting" in value &&
  typeof value.cloudWaiting === "boolean" &&
  "activeChoice" in value &&
  (value.activeChoice === null || typeof value.activeChoice === "string") &&
  "menuOpen" in value &&
  typeof value.menuOpen === "boolean" &&
  "switchFailure" in value &&
  isSwitchFailure(value.switchFailure) &&
  "noSoundDevice" in value &&
  (value.noSoundDevice === null || typeof value.noSoundDevice === "string");

const isPreviewSnapshot = (value: unknown): value is PreviewSnapshot =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  (value.id === null || Number.isSafeInteger(value.id)) &&
  "floating" in value &&
  typeof value.floating === "boolean" &&
  "paused" in value &&
  typeof value.paused === "boolean" &&
  "icon" in value &&
  (value.icon === null || typeof value.icon === "string") &&
  "stage" in value &&
  isPreviewStage(value.stage) &&
  "text" in value &&
  typeof value.text === "string" &&
  "anchor" in value &&
  (value.anchor === "top" || value.anchor === "bottom") &&
  "finishKey" in value &&
  (value.finishKey === null || typeof value.finishKey === "string") &&
  hasMicrophoneState(value) &&
  "cancel" in value &&
  isCancelPrompt(value.cancel) &&
  "skipKey" in value &&
  isSkipKey(value.skipKey);

const isPreviewLevel = (value: unknown): value is { loudness: number } =>
  typeof value === "object" &&
  value !== null &&
  "loudness" in value &&
  typeof value.loudness === "number" &&
  Number.isFinite(value.loudness);

const dotScopePhaseFor = (stage: PreviewStage): DotScopePhase => {
  switch (stage) {
    case "tapHint":
    case "hidden":
      return DOT_SCOPE_PHASES.hidden;
    case "listening":
    case "locked":
      return DOT_SCOPE_PHASES.listening;
    case "finishing":
    case "cleaningUp":
      return DOT_SCOPE_PHASES.finishing;
    default: {
      stage satisfies never;
      return panic("unexpected dictation preview stage");
    }
  }
};

/** Whether the stage shows before there is any text, as it says what the
 *  speaker can press or waits for. Mirrors `visible` in `dictation_preview.rs`. */
const STAGE_SHOWS_WITHOUT_TEXT = {
  cleaningUp: true,
  finishing: false,
  hidden: false,
  listening: false,
  locked: true,
  tapHint: true,
} as const satisfies Record<PreviewStage, boolean>;

const isPreviewVisible = ({
  cancel,
  cloudWaiting,
  floating,
  noSoundDevice,
  stage,
  text,
}: PreviewSnapshot): boolean =>
  cancel === CANCEL_PROMPTS.pressAgain ||
  noSoundDevice !== null ||
  (cloudWaiting && stage !== "hidden") ||
  (floating && stage !== "hidden") ||
  STAGE_SHOWS_WITHOUT_TEXT[stage] ||
  (stage !== "hidden" && text !== "");

const acceptsPreviewLevel = (snapshot: PreviewSnapshot): boolean =>
  !snapshot.paused &&
  !snapshot.awaitingSound &&
  isPreviewVisible(snapshot) &&
  (snapshot.stage === "listening" || snapshot.stage === "locked");

/** Fixed codes only: the panel never reports what it shows. */
const reportPreviewFailure = (
  code: "invokeFailed" | "invalidResponse",
  rejection?: unknown,
) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES[code],
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.main,
  });
};

const control = (
  id: number,
  action: "pause" | "resume" | "discard" | "finish",
) => {
  invoke("dictation_preview_control", { id, action }).catch(
    (error: unknown) => {
      reportPreviewFailure("invokeFailed", error);
    },
  );
};

type Drag = { id: number; dx: number; dy: number; end: boolean };

const drag = (movement: Drag) => {
  invoke("dictation_preview_drag", movement).catch((error: unknown) => {
    reportPreviewFailure("invokeFailed", error);
  });
};

const listenForPointerExit = (handler: () => void) =>
  subscribeDesktopEvent({
    event: "dictation-preview-pointer-left",
    handler,
    onError: (rejection) => {
      reportPreviewFailure("invokeFailed", rejection);
    },
  });

const reportRegions = (measurement: PreviewRegions) => {
  invoke("dictation_preview_regions", measurement).catch((error: unknown) => {
    reportPreviewFailure("invokeFailed", error);
  });
};

const microphones = {
  read: async () => invoke<unknown>("dictation_get_microphones"),
  menu: (id: number, open: boolean) => {
    invoke("dictation_preview_menu", { id, open }).catch((error: unknown) => {
      reportPreviewFailure("invokeFailed", error);
    });
  },
  choose: (id: number, deviceId: string | null) => {
    invoke("dictation_preview_switch", { id, deviceId }).catch(
      (error: unknown) => {
        reportPreviewFailure("invokeFailed", error);
      },
    );
  },
};

const DictationPreviewApp = () => {
  const t = useTranslations("dictation.preview");
  const tStage = useTranslations();
  const [snapshot, setSnapshot] = useState<PreviewSnapshot>(HIDDEN);
  const loudnessRef = useRef(SILENT_DBFS);

  useMountEffect(() => {
    let disposed = false;
    let newest = 0;
    const refresh = async () => {
      const request = ++newest;
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("dictation_preview_get_snapshot"),
      );
      if (disposed || request !== newest) {
        return;
      }
      if (Result.isError(result)) {
        reportPreviewFailure("invokeFailed");
        return;
      }
      if (!isPreviewSnapshot(result.value)) {
        reportPreviewFailure("invalidResponse");
        return;
      }
      if (!acceptsPreviewLevel(result.value)) {
        loudnessRef.current = SILENT_DBFS;
      }
      setSnapshot(result.value);
    };
    const stopListening = subscribeDesktopEvent({
      event: PREVIEW_CHANGED_EVENT,
      handler: () => {
        void refresh();
      },
      onError: (rejection) => {
        reportPreviewFailure("invokeFailed", rejection);
      },
      // Read again once the listener is live: a change emitted before then
      // is in the snapshot.
      onSubscribed: () => {
        void refresh();
      },
    });
    const stopLevelListening = subscribeDesktopEvent<unknown>({
      event: PREVIEW_LEVEL_EVENT,
      handler: ({ payload }) => {
        if (isPreviewLevel(payload)) {
          loudnessRef.current = payload.loudness;
        }
      },
      onError: (rejection) => {
        reportPreviewFailure("invokeFailed", rejection);
      },
    });
    void refresh();
    return () => {
      disposed = true;
      stopListening();
      stopLevelListening();
    };
  });

  const cardRef = useRef<HTMLElement>(null);
  const [cardOverflowing, setCardOverflowing] = useState(false);
  const reportedCardRegions = useRef(false);

  const { awaitingSound, cancel, finishKey, noSoundDevice, skipKey, stage } =
    snapshot;
  const waitingForSound =
    awaitingSound && (stage === "listening" || stage === "locked");
  const asksToCancel = cancel === CANCEL_PROMPTS.pressAgain;
  // A cancel to confirm shows even beside a password field.
  const visible = isPreviewVisible(snapshot);
  const shownText = stage === "hidden" ? "" : snapshot.text;
  const cardScrollable =
    !snapshot.floating &&
    visible &&
    stage !== "tapHint" &&
    shownText !== "" &&
    cardOverflowing;

  const reportCardRegions = useLatestCallback(() => {
    if (snapshot.floating || snapshot.id === null) {
      return;
    }
    const regions =
      cardScrollable && cardRef.current ? [roundedRegion(cardRef.current)] : [];
    if (regions.length > 0 || reportedCardRegions.current) {
      reportedCardRegions.current = regions.length > 0;
      reportRegions({ id: snapshot.id, regions, dragging: false });
    }
  });

  useLayoutSyncEffect(() => {
    if (!cardScrollable || !cardRef.current) {
      if (reportedCardRegions.current) {
        reportCardRegions();
      }
      return undefined;
    }
    reportCardRegions();
    const observer = new ResizeObserver(reportCardRegions);
    observer.observe(cardRef.current);
    window.addEventListener("resize", reportCardRegions);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reportCardRegions);
    };
  }, [cardScrollable, reportCardRegions]);
  const showsWaiting =
    snapshot.cloudWaiting && stage !== "hidden" && !asksToCancel;
  const footer = (() => {
    if (asksToCancel) {
      return {
        kind: "cancelAgain" as const,
        content: (
          <p className="leading-6">
            {t.rich("cancelAgain", {
              key: (chunks) => <InlineKeycap label={chunkText(chunks)} />,
            })}
          </p>
        ),
      };
    }
    if (stage === "locked") {
      return {
        kind: "locked" as const,
        content: (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {finishKey === null ? null : (
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                {t.rich("finishHint", {
                  key: () => (
                    <Keycaps
                      caps={[{ id: "finish", label: finishKey }]}
                      size="sm"
                    />
                  ),
                })}
              </span>
            )}
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              {t.rich("cancelHint", {
                key: (chunks) => (
                  <Keycaps
                    caps={[{ id: "cancel", label: chunkText(chunks) }]}
                    size="sm"
                  />
                ),
              })}
            </span>
          </div>
        ),
      };
    }
    if (stage === "cleaningUp" && skipKey === SKIP_KEYS.taken) {
      return {
        kind: "cleaningUp" as const,
        content: (
          <p className="leading-6">
            {t.rich("skipHint", {
              key: (chunks) => <InlineKeycap label={chunkText(chunks)} />,
            })}
          </p>
        ),
      };
    }
    return null;
  })();
  const hasContentAboveFooter =
    stage !== "hidden" ||
    noSoundDevice !== null ||
    showsWaiting ||
    shownText !== "";
  if (snapshot.floating) {
    return (
      <main
        className="dictation-preview-window"
        data-floating=""
        onPointerDownCapture={({ target }) => {
          if (
            snapshot.menuOpen &&
            snapshot.id !== null &&
            target instanceof Element &&
            !target.closest(
              '[data-slot="microphone-menu"], [data-microphone-trigger]',
            )
          ) {
            microphones.menu(snapshot.id, false);
          }
        }}
        aria-live="polite"
      >
        {visible ? (
          <FloatingDictationBar
            key={snapshot.id}
            snapshot={snapshot}
            loudnessRef={loudnessRef}
            control={control}
            drag={drag}
            onRegions={reportRegions}
            listenForPointerExit={listenForPointerExit}
            microphones={microphones}
          />
        ) : null}
      </main>
    );
  }
  return (
    <main
      className="dictation-preview-window flex h-dvh justify-center p-2"
      data-anchor={snapshot.anchor}
    >
      {/* Mounted before there is anything to say, so the first stage shown is
          announced too. */}
      <div aria-live="polite" className="flex max-h-full w-full flex-col">
        {stage === "tapHint" && finishKey !== null ? (
          <DictationBubble
            className="w-full space-y-1 text-sm leading-snug"
            loudnessRef={loudnessRef}
            stage={null}
          >
            <p className="leading-6">
              {t.rich("tapHint", {
                key: () => <InlineKeycap label={finishKey} />,
              })}
            </p>
            <p className="leading-6">
              {renderKeyPlaceholder(
                tStage("tray.dictationHint", { key: KEY_SENTINEL }),
                finishKey,
              )}
            </p>
          </DictationBubble>
        ) : null}
        {visible && stage !== "tapHint" ? (
          <DictationBubble
            className="flex max-h-full min-h-0 w-full flex-col"
            label={t("label")}
            loudnessRef={loudnessRef}
            ref={cardRef}
            stage={
              stage === "hidden"
                ? null
                : {
                    label: waitingForSound ? "" : tStage(STAGE_LABELS[stage]),
                    phase: dotScopePhaseFor(stage),
                    muted: waitingForSound,
                  }
            }
          >
            {noSoundDevice !== null ? (
              <TruncatedText
                className="text-destructive mt-0.5 shrink-0 text-xs font-medium wrap-anywhere"
                lines={2}
                render={<p />}
              >
                {tStage("dictation.microphone.noSound", {
                  device: `\u2068${noSoundDevice}\u2069`,
                })}
              </TruncatedText>
            ) : null}
            {showsWaiting ? (
              <p className="text-muted-foreground mt-0.5 shrink-0 text-xs">
                {t("waiting")}
              </p>
            ) : null}
            <DictationPreviewText
              className={cn(
                "min-h-0 w-full text-sm leading-5",
                shownText !== "" && "mt-1",
              )}
              onOverflowChange={setCardOverflowing}
              text={shownText}
            />
            {footer !== null ? (
              <footer
                className={cn(
                  "shrink-0 text-xs font-medium",
                  hasContentAboveFooter &&
                    "border-border mt-1.5 border-t pt-1.5",
                  footer.kind === "cancelAgain"
                    ? "text-destructive"
                    : "text-foreground",
                )}
                data-slot="dictation-footer"
              >
                {footer.content}
              </footer>
            ) : null}
          </DictationBubble>
        ) : null}
      </div>
    </main>
  );
};

export default DictationPreviewApp;
