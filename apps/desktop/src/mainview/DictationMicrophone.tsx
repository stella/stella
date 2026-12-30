import { useRef, useState } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatest } from "@stll/ui/effects";
import { usePrefersReducedMotion } from "@stll/ui/hooks/use-prefers-reduced-motion";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { DOT_SCOPE_PHASES, SILENT_DBFS } from "../dictation/dot-scope.logic";
import { DotScope } from "../dictation/DotScope";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import type { DesktopTelemetryWindow } from "../telemetry/desktop-telemetry";
import {
  isMicrophoneLevel,
  isMicrophonesSnapshot,
  METER_FLOOR_DB,
  MICROPHONE_LEVEL_EVENT,
  MICROPHONE_TEST_ENDED_EVENT,
  microphoneChoice,
  selectedMicrophone,
  SYSTEM_DEFAULT,
  testMessage,
} from "./dictation-microphone";
import type {
  MicrophoneLevel,
  MicrophonesSnapshot,
  MicrophoneTestOutcome,
} from "./dictation-microphone";
import { DictationDetail } from "./DictationDetail";

/** With reduced motion the level is read out twice a second, not 25 times. */
const REDUCED_MOTION_INTERVAL_MS = 500;

/**
 * The microphone choice as a Settings row: the select and its test beside
 * the name, what the test hears under them while it runs. `focused` moves focus to the select once, for a link that
 * opens Settings on this choice.
 */
export const DictationMicrophoneRow = ({
  active,
  focused,
  onFocused,
}: {
  active: boolean;
  focused: boolean;
  onFocused: () => void;
}) => {
  const t = useTranslations("dictation.microphone");
  const ids = settingsRowIds("dictation-microphone");
  const tSettings = useTranslations("clipboardSettings");
  const [failed, setFailed] = useState(false);
  // On returning to Basics, read the device after its last write and
  // wait for any test to stop before starting a new one.
  const stopping = useRef(Promise.resolve());
  const choosing = useRef(Promise.resolve());
  const [saving, setSaving] = useState(false);
  const trackChoice = async (write: Promise<void>) => {
    choosing.current = write;
    setSaving(true);
    await write;
    if (choosing.current === write) {
      setSaving(false);
    }
  };
  return (
    <DictationMicrophoneChoice
      active={active}
      pendingStop={stopping}
      pendingChoice={choosing}
      saving={saving}
      onChoosing={(write) => {
        void trackChoice(write);
      }}
      onSaveFailed={setFailed}
      focused={focused}
      labelledBy={ids.label}
      layout={({ message, meter, select, test }) => (
        <SettingsRow
          footer={
            meter === null && message === null && !failed ? undefined : (
              <div className="flex min-w-0 flex-wrap items-center gap-3">
                {meter}
                {message}
                {failed && (
                  <p
                    className="text-destructive-foreground text-xs"
                    role="alert"
                  >
                    {tSettings("errorSave")}
                  </p>
                )}
              </div>
            )
          }
          id="dictation-microphone"
          title={<DictationDetail detail={t("hint")} title={t("title")} />}
        >
          <div className="flex min-w-0 items-center gap-2">
            {select}
            {test}
          </div>
        </SettingsRow>
      )}
      onFocused={onFocused}
      telemetryWindow={DESKTOP_TELEMETRY_WINDOWS.main}
    />
  );
};

/** What the choice is drawn from. */
type MicrophoneChoiceParts = {
  /** What the test found; `null` before it found anything. */
  message: ReactNode;
  /** The live level; `null` unless a test runs. */
  meter: ReactNode;
  outcome: MicrophoneTestOutcome;
  select: ReactNode;
  /** Starts the test, and stops it. */
  test: ReactNode;
};

const useMicrophones = (
  telemetryWindow: DesktopTelemetryWindow,
  active: boolean,
  pendingChoice?: RefObject<Promise<void>>,
) => {
  const [snapshot, setSnapshot] = useState<MicrophonesSnapshot | null>(null);
  // The list follows devices plugged in or out while the window was away.
  useExternalSyncEffect(() => {
    if (!active) {
      return undefined;
    }
    let disposed = false;
    const read = async () => {
      if (pendingChoice) {
        await pendingChoice.current;
        if (disposed) {
          return;
        }
      }
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("dictation_get_microphones"),
      );
      if (disposed) {
        return;
      }
      if (Result.isError(result) || !isMicrophonesSnapshot(result.value)) {
        reportChoiceFailure(telemetryWindow);
        return;
      }
      setSnapshot(result.value);
    };
    const onFocus = () => {
      void read();
    };
    void read();
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [active, pendingChoice, telemetryWindow]);

  return { snapshot, setSnapshot };
};

/**
 * The microphone dictation records from, and a test of it: a live level
 * and whether speech is coming through. Settings and setup lay the parts
 * out their own way; both read and store the same choice.
 */
type ChoiceProps = {
  saving?: boolean;
  pendingStop?: RefObject<Promise<void>>;
  pendingChoice?: RefObject<Promise<void>>;
  onChoosing?: (write: Promise<void>) => void;
  onSaveFailed?: (failed: boolean) => void;
  /** Shown until the microphones are read. */
  fallback?: ReactElement | null;
  focused?: boolean;
  /** The id of the text that names the select. */
  labelledBy: string;
  layout: (parts: MicrophoneChoiceParts) => ReactNode;
  onFocused?: () => void;
  telemetryWindow: DesktopTelemetryWindow;
  /** How the select is drawn: a field, or a row's second line. */
  variant?: "field" | "text";
};

export const DictationMicrophoneChoice = ({
  active = true,
  ...props
}: ChoiceProps & { active?: boolean }) => {
  // Retain the last successful read when re-enumerating fails. Only the
  // test and its listeners need to unmount when leaving Basics.
  const devices = useMicrophones(
    props.telemetryWindow,
    active,
    props.pendingChoice,
  );
  return active ? (
    <ActiveMicrophoneChoice {...props} devices={devices} />
  ) : null;
};

type TestReading =
  | { kind: "none" }
  | { kind: "level"; device: string; level: MicrophoneLevel }
  | { kind: "interrupted" };

const NO_READING: TestReading = { kind: "none" };

const useMicrophoneTest = ({
  pendingStop,
  telemetryWindow,
}: {
  pendingStop: RefObject<Promise<void>> | undefined;
  telemetryWindow: DesktopTelemetryWindow;
}) => {
  /** The microphone under test; a new object starts a new test. */
  const [test, setTest] = useState<{
    device: string;
    id: string | null;
    testId: string;
  } | null>(null);
  const [reading, setReading] = useState<TestReading>(NO_READING);
  const reducedMotion = useLatest(usePrefersReducedMotion());
  const lastShown = useRef(0);
  /** Settles once the test before is over, so a new one is not stopped. */
  const localStop = useRef(Promise.resolve());
  const stopping = pendingStop ?? localStop;

  // A test runs from here to the clean-up: it starts once both listeners
  // are live, and stops when the window loses focus or this row goes away.
  useExternalSyncEffect(() => {
    if (test === null) {
      return undefined;
    }
    let disposed = false;
    let started: Promise<boolean> | null = null;
    let ready = 0;
    const endFromNative = () => {
      if (disposed) {
        return;
      }
      setReading((current) =>
        current.kind === "level" && testMessage(current.level) !== null
          ? current
          : { kind: "interrupted" },
      );
      setTest(null);
    };
    const start = async () => {
      await stopping.current;
      if (disposed) {
        return false;
      }
      const running = await runCommand(
        "dictation_test_microphone_start",
        telemetryWindow,
        { id: test.id, testId: test.testId },
      );
      if (!running) {
        endFromNative();
      }
      return running;
    };
    const stop = async () => {
      // Stopping before the start has landed would leave it running.
      if (await started) {
        await runCommand("dictation_test_microphone_stop", telemetryWindow, {
          testId: test.testId,
        });
      }
    };
    const onError = (rejection: unknown) => {
      reportChoiceFailure(telemetryWindow, rejection);
      endFromNative();
    };
    const onSubscribed = () => {
      ready += 1;
      if (ready === 2 && !disposed) {
        started = start();
      }
    };
    const stopLevels = subscribeDesktopEvent<unknown>({
      event: MICROPHONE_LEVEL_EVENT,
      handler: ({ payload }) => {
        if (
          disposed ||
          !isMicrophoneLevel(payload) ||
          payload.testId !== test.testId
        ) {
          return;
        }
        const now = performance.now();
        const settled = payload.status !== "listening" || payload.finished;
        if (
          reducedMotion.current &&
          !settled &&
          now - lastShown.current < REDUCED_MOTION_INTERVAL_MS
        ) {
          return;
        }
        lastShown.current = now;
        setReading({ kind: "level", device: test.device, level: payload });
      },
      onError,
      onSubscribed,
    });
    const stopEnded = subscribeDesktopEvent({
      event: MICROPHONE_TEST_ENDED_EVENT,
      handler: ({ payload }) => {
        if (payload === test.testId) {
          endFromNative();
        }
      },
      onError,
      onSubscribed,
    });
    const onBlur = () => {
      setTest(null);
    };
    window.addEventListener("blur", onBlur);
    return () => {
      disposed = true;
      stopLevels();
      stopEnded();
      window.removeEventListener("blur", onBlur);
      // A test that never started leaves the one before to finish stopping.
      if (started !== null) {
        stopping.current = stop();
      }
    };
  }, [reducedMotion, stopping, telemetryWindow, test]);

  return { reading, setReading, setTest, testing: test !== null };
};

const ActiveMicrophoneChoice = ({
  saving = false,
  pendingStop,
  pendingChoice,
  onChoosing,
  onSaveFailed,
  fallback = null,
  focused = false,
  labelledBy,
  layout,
  onFocused,
  telemetryWindow,
  variant = "field",
  devices,
}: ChoiceProps & { devices: ReturnType<typeof useMicrophones> }) => {
  const t = useTranslations("dictation.microphone");
  const tNotice = useTranslations("dictation.notice");
  const tResult = useTranslations("transcribe.result");
  const reportFailure = () => {
    reportChoiceFailure(telemetryWindow);
  };
  const command = async (name: string, args?: Record<string, unknown>) =>
    runCommand(name, telemetryWindow, args);
  const trigger = useRef<HTMLButtonElement>(null);
  const { snapshot, setSnapshot } = devices;
  const { reading, setReading, setTest, testing } = useMicrophoneTest({
    pendingStop,
    telemetryWindow,
  });

  useExternalSyncEffect(() => {
    if (focused && snapshot !== null) {
      trigger.current?.focus();
      trigger.current?.scrollIntoView({ block: "center" });
      onFocused?.();
    }
  }, [focused, onFocused, snapshot]);

  if (snapshot === null) {
    return fallback;
  }
  const value = selectedMicrophone(snapshot);
  const defaultLabel =
    snapshot.defaultName === null
      ? t("systemDefault")
      : t("systemDefaultNamed", { name: snapshot.defaultName });
  const label = (option: unknown) => {
    if (option === SYSTEM_DEFAULT) {
      return defaultLabel;
    }
    const device = snapshot.devices.find(({ id }) => id === option);
    if (device) {
      return device.bluetooth
        ? t("bluetoothDevice", { name: device.name })
        : device.name;
    }
    return snapshot.chosenMissing === null
      ? null
      : t("notConnected", { name: snapshot.chosenMissing });
  };

  const choose = async (next: string) => {
    setTest(null);
    setReading(NO_READING);
    if (pendingChoice) {
      await pendingChoice.current;
    }
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("dictation_set_microphone", {
        id: microphoneChoice(next),
      }),
    );
    if (Result.isError(result) || !isMicrophonesSnapshot(result.value)) {
      onSaveFailed?.(true);
      reportFailure();
      return;
    }
    onSaveFailed?.(false);
    setSnapshot(result.value);
  };

  const selectedDeviceName =
    snapshot.devices.find(({ id }) => id === value)?.name ??
    snapshot.chosenMissing ??
    defaultLabel;
  const startTest = () => {
    setReading(NO_READING);
    // A native stop returns before the recorder thread sends its last
    // events. Only accept events from this test.
    setTest({
      device: selectedDeviceName,
      id: microphoneChoice(value),
      testId: crypto.randomUUID(),
    });
  };

  const level = reading.kind === "level" ? reading.level : null;
  const message: MicrophoneTestOutcome =
    reading.kind === "interrupted" ? "interrupted" : testMessage(level);
  const device =
    reading.kind === "level"
      ? (reading.level.device ?? reading.device)
      : selectedDeviceName;
  const statusText = (() => {
    switch (message) {
      case "hearing":
        return t("hearing");
      case "interrupted":
        return t("interrupted");
      case "lidClosed":
        return tNotice("lidClosedBody");
      case "noSound":
        return t("noSound", { device });
      case null:
        return null;
      default:
        message satisfies never;
        return panic("Unknown microphone test message.");
    }
  })();

  // A fragment, so the component returns an element whatever the layout
  // hands back.
  return (
    <>
      {layout({
        message:
          statusText === null ? null : (
            <p
              aria-live="polite"
              className={
                message === "hearing"
                  ? "text-success-foreground text-xs"
                  : "text-destructive-foreground text-xs"
              }
            >
              {statusText}
              {level?.status === "zeros" ? (
                <>
                  {" "}
                  <Button
                    onClick={() => {
                      void command("permissions_open_settings", {
                        permission: "microphone",
                      });
                    }}
                    size="inline"
                    variant="link"
                  >
                    {t("checkAccess")}
                  </Button>
                </>
              ) : null}
            </p>
          ),
        meter: testing ? <LevelMeter level={level} label={t("level")} /> : null,
        outcome: message,
        select: (
          <Select
            // Looking for another microphone ends the test of this one.
            onOpenChange={(open) => {
              if (open) {
                setTest(null);
              }
            }}
            onValueChange={(next) => {
              if (typeof next === "string") {
                const write = choose(next);
                onChoosing?.(write);
              }
            }}
            value={value}
          >
            <SelectTrigger
              aria-labelledby={labelledBy}
              className={variant === "field" ? "w-56" : undefined}
              ref={trigger}
              variant={variant}
            >
              <SelectValue>{label}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={SYSTEM_DEFAULT}>{defaultLabel}</SelectItem>
              {snapshot.devices.map((input) => (
                <SelectItem key={input.id} value={input.id}>
                  {label(input.id)}
                </SelectItem>
              ))}
              {snapshot.chosenMissing === null ||
              snapshot.chosen === null ? null : (
                <SelectItem disabled value={snapshot.chosen}>
                  {label(snapshot.chosen)}
                </SelectItem>
              )}
            </SelectPopup>
          </Select>
        ),
        // The row names the microphone; the button says only what it does.
        test: (
          <Button
            aria-label={testing ? undefined : t("test")}
            disabled={saving && !testing}
            disabledReason={tResult("savingToMatter")}
            onClick={() => {
              if (testing) {
                setTest(null);
              } else {
                startTest();
              }
            }}
            variant="outline"
          >
            {testing ? t("stopTest") : t("testShort")}
          </Button>
        ),
      })}
    </>
  );
};

/** What the microphone hears, drawn as a dictation draws it. */
const LevelMeter = ({
  label,
  level,
}: {
  label: string;
  level: MicrophoneLevel | null;
}) => {
  const levelDb = level?.levelDb ?? SILENT_DBFS;
  const loudnessRef = useLatest(levelDb);
  return (
    <div
      aria-label={label}
      aria-valuemax={0}
      aria-valuemin={METER_FLOOR_DB}
      aria-valuenow={Math.round(Math.max(METER_FLOOR_DB, levelDb))}
      data-slot="microphone-meter"
      data-status={level?.status ?? "idle"}
      role="meter"
    >
      <DotScope loudnessRef={loudnessRef} phase={DOT_SCOPE_PHASES.listening} />
    </div>
  );
};

/** Runs a native command; false when it failed, which telemetry hears of. */
const runCommand = async (
  name: string,
  window: DesktopTelemetryWindow,
  args?: Record<string, unknown>,
) => {
  const result = await Result.tryPromise(async () => invoke(name, args));
  if (Result.isError(result)) {
    reportChoiceFailure(window);
    return false;
  }
  return true;
};

const reportChoiceFailure = (
  window: DesktopTelemetryWindow,
  rejection?: unknown,
) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    ...rejectionReason(rejection),
    window,
  });
};
