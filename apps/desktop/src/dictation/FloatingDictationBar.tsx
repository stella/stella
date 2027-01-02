import { useRef, useState } from "react";
import type { PointerEvent, Ref, RefObject } from "react";

import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import {
  AppWindowIcon,
  CheckIcon,
  ChevronDownIcon,
  GripVerticalIcon,
} from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedEventHandler } from "@stll/ui/use-contained-handler";

import { ClipboardSourceIcon } from "../clipboard/ClipboardSourceIcon";
import { microphoneChoice } from "../mainview/dictation-microphone";
import { useMicrophones } from "../mainview/use-microphones";
import { DESKTOP_TELEMETRY_WINDOWS } from "../telemetry/desktop-telemetry";
import {
  chunkText,
  InlineKeycap,
  KEY_SENTINEL,
  renderKeyPlaceholder,
} from "./DictationKeycap";
import type { PreviewSnapshot } from "./DictationPreviewApp";
import { DictationPreviewText } from "./DictationPreviewText";
import { DotScope } from "./DotScope";
import { STAGE_LABELS } from "./preview-stages";

import "./floating-dictation.css";

type Action = "pause" | "resume" | "discard" | "finish";

// Long shortcuts crowd the microphone warning inside the 380 px panel.
const MAX_KEYCAP_WITH_WARNING = 4;

export const roundedRegion = (node: HTMLElement) => {
  const { x, y, width, height } = node.getBoundingClientRect();
  const corner = getComputedStyle(node).borderTopLeftRadius;
  // Unknown units must not turn a transparent corner into a click target.
  const radius = parseDecimalToken(
    corner.endsWith("px") ? corner.slice(0, -2) : null,
    {
      sign: "unsigned",
    },
  ).unwrapOr(Math.min(width, height) / 2);
  return { x, y, width, height, radius };
};

export type PreviewRegions = {
  id: number;
  regions: ReturnType<typeof roundedRegion>[];
  dragging: boolean;
};

type FloatingDictationBarProps = {
  listenForPointerExit: (handler: () => void) => () => void;
  onRegions: (measurement: PreviewRegions) => void;
  snapshot: PreviewSnapshot;
  microphones: {
    read: () => Promise<unknown>;
    menu: (id: number, open: boolean) => void;
    choose: (id: number, deviceId: string | null) => void;
  };
  loudnessRef: RefObject<number>;
  control: (id: number, action: Action) => void;
  drag: (movement: {
    id: number;
    dx: number;
    dy: number;
    end: boolean;
  }) => void;
};

const capsuleAnnouncement = (
  stage: PreviewSnapshot["stage"],
  paused: boolean,
  awaitingSound: boolean,
) => {
  if (stage !== "listening" && stage !== "locked") {
    return null;
  }
  if (paused) {
    return "dictation.preview.paused" as const;
  }
  return awaitingSound ? null : STAGE_LABELS[stage];
};

const isCapsuleMuted = ({
  paused,
  awaitingSound,
  noSoundDevice,
  stage,
}: PreviewSnapshot) =>
  paused ||
  awaitingSound ||
  noSoundDevice !== null ||
  (stage !== "listening" && stage !== "locked");

const isSpeechScrollable = (
  snapshot: PreviewSnapshot,
  warning: boolean,
  speechOverflowing: boolean,
) =>
  speechOverflowing &&
  !snapshot.menuOpen &&
  snapshot.text !== "" &&
  snapshot.cancel !== "pressAgain" &&
  !(warning && snapshot.switchFailure === "lidClosed") &&
  snapshot.stage !== "tapHint" &&
  snapshot.stage !== "hidden";

const collectFloatingRegions = ({
  acceptsPointer,
  capsule,
  menu,
  speech,
  speechScrollable,
}: {
  acceptsPointer: boolean;
  capsule: HTMLElement | null;
  menu: HTMLDivElement | null;
  speech: HTMLDivElement | null;
  speechScrollable: boolean;
}) => {
  const regions: ReturnType<typeof roundedRegion>[] = [];
  if (acceptsPointer && capsule) {
    regions.push(roundedRegion(capsule));
  }
  if (acceptsPointer && menu) {
    regions.push(roundedRegion(menu));
  }
  if (speechScrollable && speech) {
    regions.push(roundedRegion(speech));
  }
  return regions;
};

export const FloatingDictationBar = ({
  snapshot,
  loudnessRef,
  onRegions,
  listenForPointerExit,
  control,
  drag,
  microphones,
}: FloatingDictationBarProps) => {
  const {
    id,
    stage,
    icon,
    noSoundDevice,
    awaitingSound,
    paused,
    menuOpen,
    switchFailure,
  } = snapshot;
  const t = useTranslations();
  const previous = useRef<{ x: number; y: number } | null>(null);
  const interactive = stage === "locked" && id !== null;
  const controls = interactive && !menuOpen;
  const listening = stage === "listening" || stage === "locked";
  const warning = noSoundDevice !== null && !paused && id !== null && listening;
  const announcement = capsuleAnnouncement(stage, paused, awaitingSound);
  // Once the native window ignores clicks, the webview may never receive
  // pointerleave. Suppress stale CSS hover until the pointer comes back.
  const [outside, setOutside] = useState(false);
  useExternalSyncEffect(
    () => listenForPointerExit(() => setOutside(true)),
    [listenForPointerExit],
  );

  const capsule = useRef<HTMLElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const speech = useRef<HTMLDivElement>(null);
  const [speechOverflowing, setSpeechOverflowing] = useState(false);
  const reportedRegions = useRef(false);
  const acceptsPointer = interactive || warning;
  const speechScrollable = isSpeechScrollable(
    snapshot,
    warning,
    speechOverflowing,
  );
  const trackRegions = acceptsPointer || speechScrollable;
  const reportRegions = useLatestCallback(() => {
    if (id === null) {
      return;
    }
    const regions = collectFloatingRegions({
      acceptsPointer,
      capsule: capsule.current,
      menu: menu.current,
      speech: speech.current,
      speechScrollable,
    });
    if (regions.length > 0 || reportedRegions.current) {
      reportedRegions.current = regions.length > 0;
      onRegions({
        id,
        regions,
        dragging: acceptsPointer && previous.current !== null,
      });
    }
  });

  // A warning's text changes the capsule width, overflowing speech opens a
  // scrollable card, and the viewport can move surfaces without resizing them.
  useLayoutSyncEffect(() => {
    if (id === null) {
      return undefined;
    }
    const send = () => {
      const regions = collectFloatingRegions({
        acceptsPointer,
        capsule: capsule.current,
        menu: menu.current,
        speech: speech.current,
        speechScrollable,
      });
      if (regions.length > 0 || reportedRegions.current) {
        reportedRegions.current = regions.length > 0;
        onRegions({
          id,
          regions,
          dragging: acceptsPointer && previous.current !== null,
        });
      }
    };
    if (!trackRegions) {
      if (reportedRegions.current) {
        send();
      }
      return undefined;
    }
    send();
    const observer = new ResizeObserver(send);
    if (acceptsPointer && capsule.current) {
      observer.observe(capsule.current);
    }
    if (acceptsPointer && menuOpen && menu.current) {
      observer.observe(menu.current);
    }
    if (speechScrollable && speech.current) {
      observer.observe(speech.current);
    }
    window.addEventListener("resize", send);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", send);
    };
  }, [id, acceptsPointer, menuOpen, speechScrollable, trackRegions, onRegions]);

  const beginDrag = useLatestCallback((event: PointerEvent<HTMLElement>) => {
    if (
      !interactive ||
      menuOpen ||
      !event.isPrimary ||
      event.button !== 0 ||
      (event.target instanceof Element && event.target.closest("button"))
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    previous.current = { x: event.screenX, y: event.screenY };
    reportRegions();
  });

  const warningText =
    switchFailure === "microphone"
      ? "dictation.preview.switchFailed"
      : "dictation.preview.noSound";
  // On hover the name stays on the side where the sentence has it, so pause
  // and discard do not come under a pointer that was on its way to it.
  const nameEndsWarning = String(t.raw(warningText)).endsWith("</device>");
  const microphone = warning ? (
    <Button
      aria-label={noSoundDevice}
      data-microphone-trigger=""
      aria-controls={menuOpen ? "microphone-menu" : undefined}
      aria-expanded={menuOpen}
      variant="plain"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => microphones.menu(id, !menuOpen)}
    >
      <TruncatedText dir="auto">{noSoundDevice}</TruncatedText>
      <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
    </Button>
  ) : null;

  return (
    <>
      {menuOpen && warning ? (
        <MicrophoneMenu
          menu={menu}
          id={id}
          activeChoice={snapshot.activeChoice}
          microphones={microphones}
        />
      ) : (
        <PreviewMessage
          onOverflowChange={setSpeechOverflowing}
          snapshot={snapshot}
          speechOverflowing={speechOverflowing}
          speechRef={speech}
          warning={warning}
        />
      )}
      {stage === "tapHint" ? null : (
        <section
          ref={capsule}
          aria-label={t("dictation.preview.label")}
          data-slot="dictation-capsule"
          data-interactive={acceptsPointer}
          data-outside={outside}
          onPointerEnter={() => setOutside(false)}
          data-draggable={controls}
          onPointerDown={containedEventHandler(beginDrag)}
          onPointerMove={({ currentTarget, pointerId, screenX, screenY }) => {
            if (outside) {
              setOutside(false);
            }
            if (
              !interactive ||
              !currentTarget.hasPointerCapture(pointerId) ||
              !previous.current
            ) {
              return;
            }
            // Client coordinates change as the native window follows the pointer.
            const dx = screenX - previous.current.x;
            const dy = screenY - previous.current.y;
            previous.current = { x: screenX, y: screenY };
            if (dx || dy) {
              drag({ id, dx, dy, end: false });
            }
          }}
          onLostPointerCapture={() => {
            if (interactive && previous.current) {
              previous.current = null;
              reportRegions();
              drag({ id, dx: 0, dy: 0, end: true });
            }
          }}
        >
          {interactive ? (
            <GripVerticalIcon aria-hidden="true" data-slot="dictation-grip" />
          ) : null}
          <span data-slot="dictation-app">
            {icon === null ? (
              <AppWindowIcon aria-hidden="true" />
            ) : (
              <ClipboardSourceIcon iconDataUrl={icon} kind="app" size="card" />
            )}
          </span>
          {announcement === null ? null : (
            <span className="sr-only">{t(announcement)}</span>
          )}
          {/* Pause and discard take the place of the dots, or of the warning,
              so the bar keeps its width and Finish never moves away from the
              pointer. */}
          <div data-slot="dictation-middle">
            <div data-slot="dictation-reading">
              {warning && interactive ? null : (
                <DotScope
                  variant="capsule"
                  muted={isCapsuleMuted(snapshot)}
                  loudnessRef={loudnessRef}
                />
              )}
              {warning ? (
                <span data-slot="dictation-no-sound">
                  {t.rich(warningText, { device: () => microphone })}
                </span>
              ) : null}
            </div>
            {controls ? (
              <div data-slot="dictation-buttons">
                {nameEndsWarning ? null : microphone}
                {([paused ? "resume" : "pause", "discard"] as const).map(
                  (action) => (
                    <BarButton
                      action={action}
                      control={control}
                      id={id}
                      key={action}
                    />
                  ),
                )}
                {nameEndsWarning ? microphone : null}
              </div>
            ) : null}
          </div>
          {interactive ? (
            <>
              <FinishKey label={snapshot.finishKey} warning={warning} />
              <BarButton action="finish" id={id} control={control} />
            </>
          ) : null}
        </section>
      )}
    </>
  );
};

const FinishKey = ({
  label,
  warning,
}: {
  label: string | null;
  warning: boolean;
}) =>
  label === null ||
  (warning && label.length > MAX_KEYCAP_WITH_WARNING) ? null : (
    <span data-slot="dictation-finish-key" aria-hidden="true">
      <InlineKeycap label={label} />
    </span>
  );

const BarButton = ({
  action,
  control,
  id,
}: Pick<FloatingDictationBarProps, "control"> & {
  action: Action;
  id: number;
}) => {
  const t = useTranslations("dictation.preview");
  const label = t(action);
  return (
    <Button
      aria-label={label}
      data-action={action}
      onMouseDown={(event) => event.preventDefault()}
      onClick={({ detail }) => {
        if (detail <= 1) {
          control(id, action);
        }
      }}
      tooltip={label}
      variant="plain"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {GLYPHS[action]}
      </svg>
    </Button>
  );
};

const MicrophoneMenu = ({
  menu,
  id,
  activeChoice,
  microphones,
}: Pick<FloatingDictationBarProps, "microphones"> & {
  id: number;
  menu: RefObject<HTMLDivElement | null>;
  activeChoice: string | null;
}) => {
  const t = useTranslations("dictation");
  const { snapshot, options, failed } = useMicrophones({
    telemetryWindow: DESKTOP_TELEMETRY_WINDOWS.main,
    read: microphones.read,
    active: true,
    refresh: "menu",
  });
  return (
    <div
      ref={menu}
      data-slot="microphone-menu"
      role="group"
      id="microphone-menu"
      aria-label={t("microphone.title")}
      aria-busy={!snapshot && !failed}
    >
      {failed ? <p role="status">{t("preview.listFailed")}</p> : null}
      {snapshot && !failed
        ? options.map((option) => {
            const checked = microphoneChoice(option.id) === activeChoice;
            return (
              <Button
                key={option.id}
                aria-pressed={checked}
                variant="plain"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() =>
                  microphones.choose(id, microphoneChoice(option.id))
                }
              >
                <CheckIcon
                  aria-hidden="true"
                  className={
                    checked ? "size-4 shrink-0" : "invisible size-4 shrink-0"
                  }
                />
                <TruncatedText dir="auto">{option.label}</TruncatedText>
              </Button>
            );
          })
        : null}
    </div>
  );
};

const GLYPHS = {
  pause: <path d="M9 6v12M15 6v12" />,
  resume: <path d="M8 5v14l11-7z" />,
  discard: <path d="M7 7l10 10M17 7L7 17" />,
  finish: (
    <rect
      x="6"
      y="6"
      width="12"
      height="12"
      rx="2.5"
      stroke="none"
      fill="currentColor"
    />
  ),
} satisfies Record<Action, React.ReactNode>;

const PreviewMessage = ({
  onOverflowChange,
  snapshot: {
    stage,
    text,
    cancel,
    cloudWaiting,
    finishKey,
    skipKey,
    switchFailure,
  },
  speechOverflowing,
  speechRef,
  warning,
}: Pick<FloatingDictationBarProps, "snapshot"> & {
  onOverflowChange: (overflowing: boolean) => void;
  speechOverflowing: boolean;
  speechRef: Ref<HTMLDivElement>;
  warning: boolean;
}) => {
  const t = useTranslations("dictation.preview");
  const translate = useTranslations();
  if (cancel === "pressAgain") {
    return (
      <div data-slot="dictation-speech">
        <p>
          {stage === "locked"
            ? t("discardAgain")
            : t.rich("cancelAgain", {
                key: (chunks) => <InlineKeycap label={chunkText(chunks)} />,
              })}
        </p>
      </div>
    );
  }
  if (warning && switchFailure === "lidClosed") {
    return (
      <p data-slot="dictation-speech">
        {translate("dictation.notice.lidClosedBody")}
      </p>
    );
  }
  if (stage === "tapHint" && finishKey !== null) {
    return (
      <div data-slot="dictation-speech">
        <p>
          {t.rich("tapHint", {
            key: () => <InlineKeycap label={finishKey} />,
          })}
        </p>
        <p>
          {renderKeyPlaceholder(
            translate("tray.dictationHint", { key: KEY_SENTINEL }),
            finishKey,
          )}
        </p>
      </div>
    );
  }
  const busy = stage === "finishing" || stage === "cleaningUp";
  if (stage === "hidden" || (!text && !busy && !cloudWaiting)) {
    return null;
  }
  let status: string | null = null;
  if (cloudWaiting) {
    status = t("waiting");
  } else if (busy) {
    status = translate(STAGE_LABELS[stage]);
  }
  return (
    <div
      data-overflowing={text ? speechOverflowing : undefined}
      data-slot="dictation-speech"
      ref={speechRef}
    >
      {text ? (
        <DictationPreviewText
          fitWidth
          onOverflowChange={onOverflowChange}
          text={text}
        />
      ) : null}
      {status === null ? null : (
        <div data-slot="dictation-status">
          <p>{status}</p>
          {stage === "cleaningUp" && skipKey === "taken" && !cloudWaiting ? (
            <p>
              {t.rich("skipHint", {
                key: (chunks) => <InlineKeycap label={chunkText(chunks)} />,
              })}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
};
