import { useRef } from "react";
import type { RefObject } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { AppWindowIcon } from "@stll/ui/icons";

import { ClipboardSourceIcon } from "../clipboard/ClipboardSourceIcon";
import type { PreviewSnapshot } from "./DictationPreviewApp";
import { DotScope } from "./DotScope";
import { STAGE_LABELS } from "./preview-stages";

import "./floating-dictation.css";

type Action = "pause" | "resume" | "discard" | "finish";

type FloatingDictationBarProps = {
  snapshot: PreviewSnapshot;
  wave: RefObject<HTMLDivElement | null>;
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
  wave,
  control,
  drag,
}: FloatingDictationBarProps) => {
  const { id, stage, icon, noSoundDevice, paused } = snapshot;
  const t = useTranslations();
  const previous = useRef<{ x: number; y: number } | null>(null);
  const interactive = stage === "locked" && id !== null;
  const listening = stage === "listening" || stage === "locked";
  return (
    <>
      <PreviewMessage snapshot={snapshot} />
      {stage === "tapHint" ? null : (
        <section
          aria-label={t("dictation.preview.label")}
          data-slot="dictation-capsule"
          data-interactive={interactive}
          onPointerDown={(event) => {
            if (
              !interactive ||
              !event.isPrimary ||
              event.button !== 0 ||
              (event.target instanceof Element &&
                event.target.closest("button"))
            ) {
              return;
            }
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            previous.current = { x: event.screenX, y: event.screenY };
          }}
          onPointerMove={({ currentTarget, pointerId, screenX, screenY }) => {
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
            wave={wave}
          />
          {noSoundDevice !== null && !paused ? (
            <span data-slot="dictation-no-sound">
              {t("dictation.preview.noSound", {
                device: `\u2068${noSoundDevice}\u2069`,
              })}
            </span>
          ) : null}
          {interactive ? (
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
  snapshot: { stage, text, cancel, finishKey, skipKey },
}: Pick<FloatingDictationBarProps, "snapshot">) => {
  const t = useTranslations("dictation.preview");
  const translate = useTranslations();
  if (cancel === "pressAgain") {
    return (
      <p data-slot="dictation-speech">
        {stage === "locked" ? t("discardAgain") : t("cancelAgain")}
      </p>
    );
  }
  if (stage === "tapHint" && finishKey !== null) {
    return (
      <div data-slot="dictation-speech">
        <p>{t("tapHint", { key: finishKey })}</p>
        <p>{translate("tray.dictationHint", { key: finishKey })}</p>
      </div>
    );
  }
  const busy = stage === "finishing" || stage === "cleaningUp";
  if (stage === "hidden" || (!text && !busy)) {
    return null;
  }
  return (
    <div data-slot="dictation-speech">
      {busy ? (
        <p>
          {translate(STAGE_LABELS[stage])}{" "}
          {stage === "cleaningUp" && skipKey === "taken"
            ? t("cleaningUpHint")
            : null}
        </p>
      ) : null}
      {text ? (
        <div className="dictation-preview-text">
          <p dir="auto">{text}</p>
        </div>
      ) : null}
    </div>
  );
};
