import { useRef, useState } from "react";
import type { PointerEvent, RefObject } from "react";

import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import { AppWindowIcon, CheckIcon, ChevronDownIcon } from "@stll/ui/icons";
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
import { DotScope } from "./DotScope";
import { STAGE_LABELS } from "./preview-stages";

import "./floating-dictation.css";

type Action = "pause" | "resume" | "discard" | "finish";

const roundedRegion = (node: HTMLElement) => {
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

export const FloatingDictationBar = ({
  snapshot,
  loudnessRef,
  onRegions,
  listenForPointerExit,
  control,
  drag,
  microphones,
}: FloatingDictationBarProps) => {
  const { id, stage, icon, noSoundDevice, paused, menuOpen, switchFailure } =
    snapshot;
  const t = useTranslations();
  const previous = useRef<{ x: number; y: number } | null>(null);
  const interactive = stage === "locked" && id !== null;
  const listening = stage === "listening" || stage === "locked";
  const warning = noSoundDevice !== null && !paused && id !== null && listening;
  // Once the native window ignores clicks, the webview may never receive
  // pointerleave. Suppress stale CSS hover until the pointer comes back.
  const [outside, setOutside] = useState(false);
  useExternalSyncEffect(
    () => listenForPointerExit(() => setOutside(true)),
    [listenForPointerExit],
  );

  const capsule = useRef<HTMLElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const acceptsPointer = interactive || warning;
  const reportRegions = useLatestCallback(() => {
    if (id === null || !capsule.current) {
      return;
    }
    const regions = [roundedRegion(capsule.current)];
    if (menu.current) {
      regions.push(roundedRegion(menu.current));
    }
    onRegions({ id, regions, dragging: previous.current !== null });
  });

  // Hover changes the capsule width without a React render. The viewport
  // can also move both surfaces without changing either one's dimensions.
  useLayoutSyncEffect(() => {
    if (!acceptsPointer || !capsule.current) {
      return undefined;
    }
    const observer = new ResizeObserver(reportRegions);
    observer.observe(capsule.current);
    if (menuOpen && menu.current) {
      observer.observe(menu.current);
    }
    window.addEventListener("resize", reportRegions);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reportRegions);
    };
  }, [acceptsPointer, menuOpen, reportRegions]);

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
        <PreviewMessage snapshot={snapshot} warning={warning} />
      )}
      {stage === "tapHint" ? null : (
        <section
          ref={capsule}
          aria-label={t("dictation.preview.label")}
          data-slot="dictation-capsule"
          data-interactive={acceptsPointer}
          data-outside={outside}
          onPointerEnter={() => setOutside(false)}
          data-draggable={interactive && !menuOpen}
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
          {icon === null ? (
            <AppWindowIcon aria-hidden="true" className="size-6 shrink-0" />
          ) : (
            <ClipboardSourceIcon iconDataUrl={icon} kind="app" size="card" />
          )}
          {listening ? (
            <span className="sr-only">
              {paused ? t("dictation.preview.paused") : t(STAGE_LABELS[stage])}
            </span>
          ) : null}
          <DotScope
            variant="capsule"
            muted={paused || noSoundDevice !== null || !listening}
            loudnessRef={loudnessRef}
          />
          {warning ? (
            <span data-slot="dictation-no-sound">
              {t.rich(
                switchFailure === "microphone"
                  ? "dictation.preview.switchFailed"
                  : "dictation.preview.noSound",
                {
                  device: () => (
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
                      <ChevronDownIcon
                        aria-hidden="true"
                        className="size-3 shrink-0"
                      />
                    </Button>
                  ),
                },
              )}
            </span>
          ) : null}
          {interactive && !menuOpen ? (
            <div data-slot="dictation-buttons">
              {(
                [paused ? "resume" : "pause", "discard", "finish"] as const
              ).map((action) => {
                const label = t(`dictation.preview.${action}`);
                return (
                  <Button
                    aria-label={label}
                    key={action}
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
              })}
            </div>
          ) : null}
        </section>
      )}
    </>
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
  snapshot: {
    stage,
    text,
    cancel,
    cloudWaiting,
    finishKey,
    skipKey,
    switchFailure,
  },
  warning,
}: Pick<FloatingDictationBarProps, "snapshot"> & { warning: boolean }) => {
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
  return (
    <div data-slot="dictation-speech">
      {cloudWaiting ? <p className="opacity-70">{t("waiting")}</p> : null}
      {busy && !cloudWaiting ? (
        <p>
          {translate(STAGE_LABELS[stage])}{" "}
          {stage === "cleaningUp" && skipKey === "taken"
            ? t.rich("cleaningUpHint", {
                key: (chunks) => <InlineKeycap label={chunkText(chunks)} />,
              })
            : null}
        </p>
      ) : null}
      {text ? <SpeechText key={text} text={text} /> : null}
    </div>
  );
};

// A constrained fit-content box retains the entire available width after
// wrapping. Use the actual line widths, measuring afresh for each transcript.
const measureLines = (paragraph: HTMLParagraphElement) => {
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  let width = 0;
  for (const rect of range.getClientRects()) {
    width = Math.max(width, rect.width);
  }
  return Math.ceil(width);
};

const SpeechText = ({ text }: { text: string }) => {
  const [paragraph, setParagraph] = useState<HTMLParagraphElement | null>(null);
  const width = useLayoutMeasurement(paragraph, measureLines, [text], 0);
  return (
    <div
      className="dictation-preview-text"
      style={{ width: width || undefined }}
    >
      <p dir="auto" ref={setParagraph}>
        {text}
      </p>
    </div>
  );
};
