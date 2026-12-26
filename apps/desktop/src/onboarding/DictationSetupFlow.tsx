import { useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Heading } from "@stll/ui/heading";
import type { SetupAction } from "@stll/ui/setup-screen";

import {
  shownCloudModel,
  suggestsCloud,
  useCloudModels,
} from "../mainview/DictationDestination";
import type { Permission } from "../shared/permissions";
import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import {
  applicableDictationScreens,
  DICTATION_SETUP_SCREENS,
  microphoneScreenPermissions,
  shownDestination,
} from "./dictation-setup-steps";
import type { DictationSetupScreen } from "./dictation-setup-steps";
import { DictationSetupScreenBody } from "./DictationSetupScreens";
import { moveFrom, shownScreen } from "./setup-screens";
import { Unread } from "./SetupScreenParts";
import type { ScreenProgress } from "./StepFooter";
import type { DictationControls } from "./use-dictation";

/** The step's own actions, for the footer the step draws them in. */
type DictationSetupActions = {
  onBack: (() => void) | undefined;
  /** None until the state is read. */
  primary: SetupAction | null;
  /** Where the screen on view is among the screens; none before they
   *  load. */
  screens: ScreenProgress | undefined;
  secondary: SetupAction | null;
};

type DictationSetupFlowProps = {
  controls: DictationControls;
  /** What leaving forward is called: Continue in the tour, Done after it. */
  finishLabel: string;
  /** Names the screens, such as "Dictation". */
  label: string;
  /** Before the first screen; absent where nothing comes before. */
  onLeaveBack?: (() => void) | undefined;
  /** After the last screen, or skipping the rest. */
  onLeaveForward: () => void;
  /** The permissions dictation needs here, as the native side lists them. */
  permissions: readonly Permission[];
  /** Draws the step's footer around its actions. */
  renderFooter: (actions: DictationSetupActions) => ReactNode;
  /** What leaving without dictation is called: Skip, or Later. */
  skipLabel: string;
};

/**
 * Dictation set up one choice per screen: the microphone with its
 * permissions, then where speech is transcribed, then whether AI cleans it
 * up. Each screen writes the same stored preference as Settings → Dictation
 * the moment it changes, so leaving at any screen keeps what was chosen and
 * the rest keeps its default.
 */
export const DictationSetupFlow = ({
  controls,
  finishLabel,
  label,
  onLeaveBack,
  onLeaveForward,
  permissions,
  renderFooter,
  skipLabel,
}: DictationSetupFlowProps) => {
  const t = useTranslations("onboarding");
  const destinationT = useTranslations("dictation.destination");
  const transcribeT = useTranslations("transcribe.destination");
  const [requested, setRequested] = useState<DictationSetupScreen>(
    DICTATION_SETUP_SCREENS[0],
  );
  const [busy, setBusy] = useState(false);
  const cloud = useCloudModels();
  const { snapshot } = controls;

  if (snapshot?.access !== "available") {
    return (
      <>
        <Heading level={1} variant="display">
          {label}
        </Heading>
        {snapshot === null && controls.unread ? (
          <div className="mt-4">
            <Unread onReload={controls.reload} />
          </div>
        ) : null}
        {renderFooter({
          onBack: onLeaveBack,
          primary: null,
          screens: undefined,
          secondary: { label: skipLabel, onAct: onLeaveForward },
        })}
      </>
    );
  }

  const screens = applicableDictationScreens(snapshot);
  const screen = shownScreen({
    order: DICTATION_SETUP_SCREENS,
    screen: requested,
    screens,
  });
  const position = screens.indexOf(screen);
  const { cloudModel, cloudModelUnreadable } = snapshot;
  const destination = shownDestination(
    snapshot,
    suggestsCloud(cloud.offered, cloudModel, cloudModelUnreadable),
  );
  const last = position === screens.length - 1;

  const go = (direction: "back" | "continue") => {
    const move = moveFrom({
      direction,
      order: DICTATION_SETUP_SCREENS,
      screen,
      screens,
    });
    switch (move.type) {
      case "screen":
        setRequested(move.screen);
        return;
      case "leaveBack":
        onLeaveBack?.();
        return;
      case "leaveForward":
        onLeaveForward();
        return;
      default:
        move satisfies never;
        panic("Unknown dictation setup move.");
    }
  };

  // The first Continue is the one that turns dictation on; every later
  // screen only changes what it shows.
  const onContinue = async () => {
    if (!snapshot.enabled) {
      setBusy(true);
      const on = await controls.turnOn();
      setBusy(false);
      if (!on) {
        return;
      }
    }
    // A suggestion the user left as it is becomes their choice here.
    if (screen === "transcription" && !snapshot.destinationChosen) {
      setBusy(true);
      const saved = await controls.setDestination(destination);
      setBusy(false);
      if (!saved) {
        return;
      }
    }
    go("continue");
  };

  const waitingFor = () => {
    if (busy) {
      return t("enablingDictation");
    }
    if (screen !== "transcription" || destination !== "cloud") {
      return undefined;
    }
    // stella AI is left as the choice only with its model on view, or with
    // the reason there is none.
    if (cloud.offered === null) {
      return cloud.reason === null ? transcribeT("loadingModel") : undefined;
    }
    return shownCloudModel(cloud.offered, cloudModel, cloudModelUnreadable) ===
      null
      ? destinationT("chooseModel")
      : undefined;
  };

  const secondary = (() => {
    if (!snapshot.enabled) {
      return { label: skipLabel, onAct: onLeaveForward };
    }
    // Past the microphone a screen shows a choice as made, which only
    // Continue saves: skipping there would leave without it.
    if (screen === "microphone") {
      return { label: t("skipRest"), onAct: onLeaveForward };
    }
    // A choice that cannot be saved must not hold the setup up.
    return !snapshot.destinationChosen && controls.failed
      ? { label: skipLabel, onAct: onLeaveForward }
      : null;
  })();

  return (
    <>
      <div
        className="motion-safe:animate-swap-in flex min-h-0 flex-1 flex-col"
        data-dictation-screen={screen}
        key={screen}
      >
        <DictationSetupScreenBody
          cloud={cloud}
          controls={controls}
          destination={destination}
          permissions={microphoneScreenPermissions(
            permissions,
            DESKTOP_PLATFORM,
          )}
          screen={screen}
          snapshot={snapshot}
        />
        {controls.failed ? (
          <p className="text-destructive-foreground mt-3 text-sm" role="alert">
            {t("dictationFailed")}
          </p>
        ) : null}
        {controls.unread ? (
          <div className="mt-3">
            <Unread onReload={controls.reload} />
          </div>
        ) : null}
      </div>
      {renderFooter({
        onBack:
          position === 0 && onLeaveBack === undefined
            ? undefined
            : () => {
                go("back");
              },
        primary: {
          label: last ? finishLabel : t("continue"),
          onAct: () => {
            void onContinue();
          },
          waitingFor: waitingFor(),
        },
        screens: {
          label,
          names: screens.map((candidate) =>
            t(`dictationSetup.screens.${candidate}`),
          ),
          position,
        },
        secondary,
      })}
    </>
  );
};
