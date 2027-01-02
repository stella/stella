import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLayoutSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { cn } from "@stll/ui/utils";

import { clipboardTimelineKeyAction } from "../clipboard/clipboard-logic";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { isImeComposing } from "../shared/ime";
import { Keycaps } from "../shared/Keycaps";
import type { Keycap } from "../shared/Keycaps";
import {
  formatShortcut,
  heldModifiers,
  keyLabel,
  modifierLabel,
  modifierOfKey,
  orderModifiers,
} from "../shared/shortcut-keys";
import type {
  KeyboardLayout,
  ShortcutKeys,
  ShortcutModifier,
} from "../shared/shortcut-keys";
import { ShortcutRecorder } from "../shared/ShortcutRecorder";
import {
  DESKTOP_PLATFORM,
  useClipboardShortcut,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import { DESKTOP_TELEMETRY_WINDOWS } from "../telemetry/desktop-telemetry";
import { reportOnboardingFailure } from "./onboarding-telemetry";
import { ONBOARDING_CLIPBOARD_SHORTCUT_EVENT } from "./onboarding-types";
import {
  ClipboardScene,
  SAMPLE_CLIP_COUNT,
  useSampleClipLabels,
} from "./SetupScenes";
import type { StepProps } from "./step-props";
import { StepFooter } from "./StepFooter";
import { feedbackForKey, feedbackForModifiers } from "./try-shortcut";
import type { TryFeedback } from "./try-shortcut";

/** How long a wrong-key hint stays before the keycaps settle again. */
const HINT_MS = 2600;

/**
 * Clipboard history: the user presses the real shortcut. Keycaps light up while
 * held and a wrong key is named, from ordinary key events while this window
 * is in front; no keystroke permission is involved. While this step is ready
 * and in front, the native shortcut handler opens the sample clipboard on this
 * page instead of the real clipboard window. Arrows or clicks select a clip,
 * Enter pastes it into the sample document, Escape closes it, and Continue
 * moves setup on.
 */
export const TryItStep = ({ onBack, onContinue }: StepProps) => {
  const t = useTranslations("onboarding");
  const shortcutT = useTranslations("shortcut");
  const locale = useLocale();
  const layout = useKeyboardLayout();
  const [shortcut, setShortcut] = useClipboardShortcut(reportOnboardingFailure);
  const [recordingRequested, setRecordingRequested] = useState(false);
  const stopRecording = () => setRecordingRequested(false);

  const recording =
    recordingRequested || shortcut?.registration === "unavailable";
  const keys = shortcut?.keys ?? null;

  const label = (value: ShortcutKeys) =>
    formatShortcut({ keys: value, layout, locale, platform: DESKTOP_PLATFORM });

  return (
    <>
      {recording ? <ClipboardScene open={false} /> : null}
      <div className="flex flex-1 flex-col items-start gap-3">
        <Heading level={1} variant="display">
          {t("tryTitle")}
        </Heading>
        {keys ? (
          <p className="text-muted-foreground max-w-md text-sm leading-relaxed">
            {t("tryBody", { shortcut: label(keys) })}
          </p>
        ) : null}
        {shortcut?.registration === "unavailable" ? (
          <p
            className="text-destructive-foreground max-w-md text-sm"
            role="alert"
          >
            {shortcutT("unavailable", { shortcut: label(shortcut.keys) })}
          </p>
        ) : null}
        {recording && shortcut ? (
          <div className="w-full max-w-md text-start">
            <ShortcutRecorder
              current={shortcut.keys}
              layout={layout}
              onCancel={stopRecording}
              onSaved={(next) => {
                setShortcut(next);
                setRecordingRequested(false);
              }}
              window={DESKTOP_TELEMETRY_WINDOWS.onboarding}
            />
          </div>
        ) : null}
        {!recording && keys ? (
          // Keyed by the shortcut, so a new one starts with nothing held.
          <ShortcutTryout
            key={shortcutId(keys)}
            keys={keys}
            layout={layout}
            onChange={() => setRecordingRequested(true)}
          />
        ) : null}
      </div>
      <StepFooter
        onBack={onBack}
        primary={{ label: t("continue"), onAct: onContinue }}
      />
    </>
  );
};

type ShortcutTryoutProps = {
  keys: ShortcutKeys;
  layout: KeyboardLayout | null;
  onChange: () => void;
};

/**
 * The keycaps and hint while the user tries `keys`. Mounted only while
 * the shortcut is not being recorded, and keyed by it, so held keys and a
 * hint never carry over to a new shortcut or a later try.
 */
const ShortcutTryout = ({ keys, layout, onChange }: ShortcutTryoutProps) => {
  const t = useTranslations("onboarding");
  const clipLabels = useSampleClipLabels();
  const locale = useLocale();
  const [held, setHeld] = useState<ShortcutModifier[]>([]);
  const [feedback, setFeedback] = useState<TryFeedback>({ type: "idle" });
  const [focused, setFocused] = useState(() => document.hasFocus());
  const [sampleOpen, setSampleOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [pastedIndex, setPastedIndex] = useState<number | null>(null);
  const swallowedKeys = useRef(new Set<string>());

  useExternalSyncEffect(() => {
    let active = true;
    const setReady = (ready: boolean) => {
      void Result.tryPromise(async () =>
        invoke("onboarding_set_try_it_ready", { ready }),
      ).then((result) => {
        if (ready && active && Result.isError(result)) {
          reportOnboardingFailure(result.error);
        }
        return undefined;
      });
    };
    const unsubscribe = subscribeDesktopEvent({
      event: ONBOARDING_CLIPBOARD_SHORTCUT_EVENT,
      handler: () => {
        setHeld([]);
        setFeedback({ type: "idle" });
        setSelectedIndex(0);
        setSampleOpen(true);
      },
      onError: reportOnboardingFailure,
      onSubscribed: () => {
        if (active) {
          setReady(true);
        }
      },
    });
    return () => {
      active = false;
      unsubscribe();
      setReady(false);
    };
  }, []);

  // In the same commit that shows the clipboard: a key pressed right then is
  // for the clip, not for the focused Continue button.
  useLayoutSyncEffect(() => {
    const focusTimer = window.setTimeout(() => {
      setFocused(document.hasFocus());
    }, 0);
    let hintTimer: number | undefined;
    const showFeedback = (next: TryFeedback) => {
      window.clearTimeout(hintTimer);
      setFeedback(next);
      if (next.type !== "idle" && next.type !== "progress") {
        hintTimer = window.setTimeout(() => {
          setFeedback({ type: "idle" });
        }, HINT_MS);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) {
        return;
      }
      if (event.repeat && swallowedKeys.current.has(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const modifiers = heldModifiers(event);
      if (sampleOpen && modifiers.length === 0) {
        if (event.key === "Escape") {
          swallowedKeys.current.add(event.key);
          event.preventDefault();
          event.stopPropagation();
          setSampleOpen(false);
          showFeedback({ type: "idle" });
          return;
        }
        if (event.key === "Enter") {
          swallowedKeys.current.add(event.key);
          event.preventDefault();
          event.stopPropagation();
          setPastedIndex(selectedIndex);
          setSampleOpen(false);
          showFeedback({ type: "idle" });
          return;
        }
        if (
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "ArrowUp" ||
          event.key === "ArrowDown"
        ) {
          swallowedKeys.current.add(event.key);
          event.preventDefault();
          event.stopPropagation();
          const direction =
            document.documentElement.dir === "rtl" ? "rtl" : "ltr";
          const action = clipboardTimelineKeyAction({
            direction,
            key: event.key,
          });
          if (action === "next") {
            setSelectedIndex((current) =>
              Math.min(SAMPLE_CLIP_COUNT - 1, current + 1),
            );
          } else if (action === "previous") {
            setSelectedIndex((current) => Math.max(0, current - 1));
          }
          showFeedback({ type: "idle" });
          return;
        }
      }
      if (
        event.key === "Tab" ||
        event.key === "Escape" ||
        (modifiers.length === 0 && (event.key === "Enter" || event.key === " "))
      ) {
        return;
      }
      event.preventDefault();
      setHeld(modifiers);
      if (modifierOfKey(event.key)) {
        showFeedback(feedbackForModifiers(keys, modifiers));
        return;
      }
      showFeedback(
        feedbackForKey({ code: event.code, held: modifiers, shortcut: keys }),
      );
    };
    const onKeyUp = (event: KeyboardEvent) => {
      swallowedKeys.current.delete(event.key);
      if (!modifierOfKey(event.key)) {
        return;
      }
      const modifiers = heldModifiers(event);
      setHeld(modifiers);
      setFeedback((previous) =>
        previous.type === "extraModifier" || previous.type === "progress"
          ? feedbackForModifiers(keys, modifiers)
          : previous,
      );
    };
    const onBlur = () => {
      swallowedKeys.current.clear();
      setHeld([]);
      setFocused(false);
    };
    const onFocus = () => setFocused(true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(hintTimer);
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [keys, sampleOpen, selectedIndex]);

  const hintText = () => {
    if (!focused) {
      return t("tryUnfocused");
    }
    if (sampleOpen) {
      return t("tryPickClip");
    }
    if (pastedIndex !== null && feedback.type === "idle") {
      return t("tryPasted");
    }
    return feedbackMessage({ feedback, keys, layout, locale, t });
  };

  return (
    <>
      <ClipboardScene
        onSelectClip={(index) => {
          setSelectedIndex(index);
          setFeedback({ type: "idle" });
        }}
        open={sampleOpen}
        pastedIndex={pastedIndex}
        selectedIndex={selectedIndex}
      />
      <div
        className={cn(
          "rounded-2xl border border-dashed p-4 transition-opacity motion-reduce:transition-none",
          focused ? "opacity-100" : "opacity-50",
        )}
        data-try-done={pastedIndex !== null ? "true" : "false"}
      >
        <Keycaps
          caps={liveKeycaps({ feedback, held, keys, layout, locale })}
          size="lg"
        />
      </div>
      <p
        aria-live="polite"
        className={cn(
          "min-h-10 max-w-md text-sm",
          isHint(feedback) && focused && !sampleOpen
            ? "text-destructive-foreground"
            : "text-muted-foreground",
        )}
      >
        {hintText()}
      </p>
      <span
        aria-label={t("trySampleClipboard")}
        aria-live="polite"
        className="sr-only"
        role="status"
      >
        {sampleOpen && clipLabels.at(selectedIndex) !== undefined
          ? t("tryClipSelected", {
              clip: clipLabels.at(selectedIndex) ?? "",
              index: selectedIndex + 1,
              total: clipLabels.length,
            })
          : ""}
      </span>
      <Button className="-ms-3" onClick={onChange} variant="ghost">
        {t("tryChange")}
      </Button>
    </>
  );
};

/** One string per shortcut, whatever order its modifiers come in. */
const shortcutId = (keys: ShortcutKeys) =>
  [...orderModifiers(keys.modifiers, DESKTOP_PLATFORM), keys.code].join("+");

function isHint(feedback: TryFeedback) {
  return (
    feedback.type === "extraModifier" ||
    feedback.type === "missingModifiers" ||
    feedback.type === "wrongKey"
  );
}

type LiveKeycapsOptions = {
  feedback: TryFeedback;
  held: readonly ShortcutModifier[];
  keys: ShortcutKeys;
  layout: KeyboardLayout | null;
  locale: string;
};

function liveKeycaps({
  feedback,
  held,
  keys,
  layout,
  locale,
}: LiveKeycapsOptions): Keycap[] {
  const caps: Keycap[] = [
    ...orderModifiers(keys.modifiers, DESKTOP_PLATFORM).map(
      (modifier): Keycap => ({
        id: modifier,
        label: modifierLabel({ locale, modifier, platform: DESKTOP_PLATFORM }),
        state: held.includes(modifier) ? "down" : "idle",
      }),
    ),
    {
      id: "key",
      label: keyLabel({ code: keys.code, layout, locale }),
      state: feedback.type === "missingModifiers" ? "wrong" : "idle",
    },
  ];
  if (feedback.type === "extraModifier") {
    caps.push({
      id: "extra",
      label: modifierLabel({
        locale,
        modifier: feedback.modifier,
        platform: DESKTOP_PLATFORM,
      }),
      state: "wrong",
    });
  }
  if (feedback.type === "wrongKey") {
    caps.push({
      id: "extra",
      label: keyLabel({ code: feedback.code, layout, locale }),
      state: "wrong",
    });
  }
  return caps;
}

type FeedbackMessageOptions = {
  feedback: TryFeedback;
  keys: ShortcutKeys;
  layout: KeyboardLayout | null;
  locale: string;
  t: ReturnType<typeof useTranslations<"onboarding">>;
};

function feedbackMessage({
  feedback,
  keys,
  layout,
  locale,
  t,
}: FeedbackMessageOptions): string {
  const modifierList = (modifiers: readonly ShortcutModifier[]) =>
    new Intl.ListFormat(locale, { type: "conjunction" }).format(
      orderModifiers(modifiers, DESKTOP_PLATFORM).map((modifier) =>
        modifierLabel({ locale, modifier, platform: DESKTOP_PLATFORM }),
      ),
    );
  const key = keyLabel({ code: keys.code, layout, locale });
  switch (feedback.type) {
    case "idle":
      return t("tryWaiting");
    case "progress":
      return t("tryKeepGoing");
    case "extraModifier":
      return t("tryExtraModifier", {
        pressed: modifierLabel({
          locale,
          modifier: feedback.modifier,
          platform: DESKTOP_PLATFORM,
        }),
        shortcut: formatShortcut({
          keys,
          layout,
          locale,
          platform: DESKTOP_PLATFORM,
        }),
      });
    case "missingModifiers":
      return t("tryMissingModifiers", {
        key,
        modifiers: modifierList(feedback.missing),
      });
    case "wrongKey":
      return t("tryWrongKey", {
        key,
        modifiers: modifierList(keys.modifiers),
        pressed: keyLabel({ code: feedback.code, layout, locale }),
      });
    default:
      feedback satisfies never;
      return panic("Unknown try-it feedback.");
  }
}
