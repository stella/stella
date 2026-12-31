import { useCallback, useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { BRAND_CLAIM } from "@stll/brand/claim";
import { BrandOpening } from "@stll/ui/brand-opening";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import type { FlutedGlassVariant } from "@stll/ui/fluted-glass";
import { SetupStage } from "@stll/ui/setup-frame";
import { cn } from "@stll/ui/utils";

import { useDesktopLanguage } from "../i18n";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import { WindowDragRegion } from "../shared/WindowDragRegion";
import { ActivityStep } from "./ActivityStep";
import { ConnectStep } from "./ConnectStep";
import { DictationStep } from "./DictationStep";
import { DoneStep } from "./DoneStep";
import { FixView } from "./FixView";
import { IntroduceDictationView } from "./IntroduceDictationView";
import { IntroduceView } from "./IntroduceView";
import { reportOnboardingFailure } from "./onboarding-telemetry";
import {
  isOnboardingSnapshot,
  ONBOARDING_CHANGED_EVENT,
} from "./onboarding-types";
import type {
  IntroducedFeature,
  OnboardingNavigation,
  OnboardingSnapshot,
  OnboardingStep,
} from "./onboarding-types";
import {
  SetupStageInteractiveProvider,
  SetupStageProvider,
} from "./SetupStage";
import "./setup-stage.css";
import { TourProgress } from "./TourProgress";
import { TryItStep } from "./TryItStep";

type FlowState =
  | { status: "loading" }
  | { status: "failed" }
  | { snapshot: OnboardingSnapshot; status: "ready" };

/** What closes the window for good, each from its own button. */
type LeaveCommand =
  "onboarding_complete" | "onboarding_dismiss" | "onboarding_open_activity";

/** Calm glass sits behind the steps, each with its own arrangement, and
 *  heavy glass closes the tour as it opened it. */
const glassOf = (
  flow: FlowState,
): { placement: number; variant: FlutedGlassVariant } => {
  if (flow.status !== "ready" || flow.snapshot.mode.type !== "tour") {
    return { placement: 0, variant: "calm" };
  }
  const { step, steps } = flow.snapshot;
  return {
    placement: steps.indexOf(step),
    variant: step === "done" ? "heavy" : "calm",
  };
};

/** Whether the step is the first that asks for something. */
const isFirstStep = ({ step, steps }: OnboardingSnapshot) =>
  steps.indexOf(step) === 1;

/** Whether the tour is at its opening, which fills the window. */
const isOpening = ({ mode, step }: OnboardingSnapshot) =>
  mode.type === "tour" && step === "welcome";

/** The step or notice on view, the same through a refresh of its details. */
const placeOf = ({ mode, step }: OnboardingSnapshot) => {
  switch (mode.type) {
    case "tour":
      return `tour ${step}`;
    case "introduce":
      return `introduce ${mode.feature}`;
    case "fix":
      return "fix";
    default:
      mode satisfies never;
      return panic("Unknown onboarding mode.");
  }
};

/** The setup window. A retry remounts the flow, which reloads it. */
const OnboardingApp = () => {
  const [attempt, setAttempt] = useState(0);
  return (
    <OnboardingFlow
      key={attempt}
      onRetry={() => setAttempt((current) => current + 1)}
    />
  );
};

/** One step at a time, driven by the native flow. */
const OnboardingFlow = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslations("onboarding");
  const language = useDesktopLanguage();
  const [flow, setFlow] = useState<FlowState>({ status: "loading" });
  // This window showed the opening, which then slides off the first step.
  const [opened, setOpened] = useState(false);
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const [stageInteractive, setStageInteractive] = useState(false);
  // Where the window was asked to close and stayed open.
  const [refusedAt, setRefusedAt] = useState<string | null>(null);
  const operations = useRef(Promise.resolve());
  const shown = flow.status === "ready" ? flow.snapshot : null;

  const enqueue = useCallback(async (operation: () => Promise<void>) => {
    const queued = operations.current.then(operation);
    operations.current = queued;
    await queued;
  }, []);

  useExternalSyncEffect(() => {
    let disposed = false;
    const refreshUnlessDisposed = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("onboarding_get_snapshot"),
      );
      if (disposed) {
        return;
      }
      if (Result.isError(result) || !isOnboardingSnapshot(result.value)) {
        reportOnboardingFailure();
        setFlow({ status: "failed" });
        return;
      }
      setFlow({ snapshot: result.value, status: "ready" });
      if (isOpening(result.value)) {
        setOpened(true);
      }
    };
    const stopFlow = subscribeDesktopEvent({
      event: ONBOARDING_CHANGED_EVENT,
      handler: () => {
        void enqueue(refreshUnlessDisposed);
      },
      onError: reportOnboardingFailure,
    });
    // Linking happens in the browser; the account event brings it back here.
    const stopAccount = subscribeDesktopEvent({
      event: "desktop-account-changed",
      handler: () => {
        void enqueue(refreshUnlessDisposed);
      },
      onError: reportOnboardingFailure,
    });
    void enqueue(refreshUnlessDisposed);
    return () => {
      disposed = true;
      stopFlow();
      stopAccount();
    };
  }, [enqueue]);

  // `from` lets the native flow ignore a repeated or stale click instead of
  // moving twice.
  const advance = async (from: OnboardingStep, input: OnboardingNavigation) => {
    await enqueue(async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("onboarding_advance", { from, input }),
      );
      if (Result.isError(result) || !isOnboardingSnapshot(result.value)) {
        reportOnboardingFailure();
        setFlow({ status: "failed" });
        return;
      }
      setFlow({ snapshot: result.value, status: "ready" });
    });
  };

  /** Asks the native flow to close the window, which stays open when it
   *  refuses. */
  const leave = async (command: LeaveCommand) => {
    const result = await Result.tryPromise(async () => invoke(command));
    if (Result.isError(result)) {
      reportOnboardingFailure();
      setRefusedAt(shown === null ? null : placeOf(shown));
    }
  };

  /** Settings hold what setup leaves out; setup is done once they open, and
   *  also when they do not. */
  const openSettingsAndLeave = async (command: LeaveCommand) => {
    const result = await Result.tryPromise(async () =>
      invoke("onboarding_open_settings"),
    );
    if (Result.isError(result)) {
      reportOnboardingFailure();
    }
    await leave(command);
  };

  if (flow.status === "loading") {
    // The opening or a step comes next, and only the native flow knows which.
    // Half of either would flash before it.
    return (
      <div className="bg-background h-dvh">
        <WindowDragRegion />
      </div>
    );
  }
  return (
    <SetupStageProvider value={stage}>
      <SetupStageInteractiveProvider value={setStageInteractive}>
        <div
          className="bg-background text-foreground relative flex h-dvh overflow-hidden"
          data-after-opening={
            opened && shown !== null && isFirstStep(shown) ? "" : undefined
          }
        >
          <WindowDragRegion />
          {opened && shown !== null ? (
            <BrandOpening
              locale={language}
              claim={BRAND_CLAIM[language]}
              leaving={!isOpening(shown)}
              onOpened={() => {
                void advance("welcome", "continue");
              }}
            />
          ) : null}
          <main
            className={cn(
              "flex h-dvh w-1/2 min-w-0 flex-col px-12 pb-8",
              DESKTOP_PLATFORM === "mac" ? "pt-16" : "pt-12",
            )}
            // Any next choice drops the message: it answers the last one alone.
            onClickCapture={() => {
              setRefusedAt(null);
            }}
          >
            {flowContent()}
            {shown !== null && refusedAt === placeOf(shown) ? (
              <p
                className="text-destructive-foreground motion-safe:animate-swap-in mt-3 text-sm text-pretty"
                role="alert"
              >
                {t("errorClose")}
              </p>
            ) : null}
          </main>
          <SetupStage
            className="w-1/2"
            interactive={stageInteractive}
            {...glassOf(flow)}
          >
            <div className="absolute inset-0" ref={setStage} />
          </SetupStage>
        </div>
      </SetupStageInteractiveProvider>
    </SetupStageProvider>
  );

  function flowContent() {
    switch (flow.status) {
      case "loading":
        return null;
      case "failed":
        return (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
            <p className="text-sm" role="alert">
              {t("errorLoad")}
            </p>
            <Button onClick={onRetry} variant="outline">
              {t("tryAgain")}
            </Button>
          </div>
        );
      case "ready":
        switch (flow.snapshot.mode.type) {
          case "fix":
            return (
              <FixView
                onDismiss={() => {
                  void leave("onboarding_dismiss");
                }}
                permissions={flow.snapshot.mode.permissions}
              />
            );
          case "introduce":
            return introduction(flow.snapshot, flow.snapshot.mode.feature);
          case "tour":
            break;
          default:
            flow.snapshot.mode satisfies never;
            return panic("Unknown onboarding mode.");
        }
        if (isOpening(flow.snapshot)) {
          return null;
        }
        return (
          <>
            <TourProgress snapshot={flow.snapshot} />
            <div
              className="motion-safe:animate-swap-in flex min-h-0 flex-1 flex-col"
              key={flow.snapshot.step}
            >
              {stepContent(flow.snapshot)}
            </div>
          </>
        );
      default:
        flow satisfies never;
        return panic("Unknown onboarding flow state.");
    }
  }

  function introduction(
    snapshot: OnboardingSnapshot,
    feature: IntroducedFeature,
  ) {
    const onDismiss = () => {
      void leave("onboarding_dismiss");
    };
    switch (feature) {
      case "activityTimeline":
        return (
          <IntroduceView
            activityPermissions={snapshot.activityPermissions}
            onDismiss={onDismiss}
            onOpenActivity={() => {
              void leave("onboarding_open_activity");
            }}
          />
        );
      case "dictation":
        return (
          <IntroduceDictationView
            dictationPermissions={snapshot.dictationPermissions}
            onDismiss={onDismiss}
            onOpenSettings={() => {
              void openSettingsAndLeave("onboarding_dismiss");
            }}
          />
        );
      default:
        feature satisfies never;
        return panic("Unknown introduced feature.");
    }
  }

  function stepContent(snapshot: OnboardingSnapshot) {
    const props = {
      // The opening plays once; nothing leads back to it.
      onBack: isFirstStep(snapshot)
        ? undefined
        : () => {
            void advance(snapshot.step, "back");
          },
      onContinue: () => {
        void advance(snapshot.step, "continue");
      },
      snapshot,
    };
    switch (snapshot.step) {
      case "welcome":
        return null;
      case "connect":
        return <ConnectStep {...props} />;
      case "activity":
        return <ActivityStep {...props} />;
      case "tryIt":
        return <TryItStep {...props} />;
      case "dictation":
        return <DictationStep {...props} />;
      case "done":
        return (
          <DoneStep
            onFinish={() => {
              void leave("onboarding_complete");
            }}
            onOpenSettings={() => {
              void openSettingsAndLeave("onboarding_complete");
            }}
            snapshot={snapshot}
          />
        );
      default:
        snapshot.step satisfies never;
        return panic("Unknown onboarding step.");
    }
  }
};

export default OnboardingApp;
