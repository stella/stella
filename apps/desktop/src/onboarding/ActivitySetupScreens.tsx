import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { ChoiceCard, ChoiceGroup } from "@stll/ui/setup-choice";
import { SetupHeading } from "@stll/ui/setup-frame";

import { PermissionsSection } from "../mainview/PermissionsSection";
import type { Permission } from "../shared/permissions";
import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import { DESKTOP_TELEMETRY_WINDOWS } from "../telemetry/desktop-telemetry";
import {
  DETAILS_CHOICE_CAPTURES,
  DETAILS_CHOICES,
  shownDetailsChoice,
} from "./activity-setup-steps";
import type {
  ActivitySetupScreen,
  DetailsAnswer,
  DetailsChoice,
} from "./activity-setup-steps";
import { ActivityExplainer } from "./ActivityExplainer";
import { ActivityScene, WindowTitlesScene } from "./SetupScenes";
import { ScreenContent } from "./SetupScreenParts";
import type {
  ActivitySetupControls,
  ActivitySetupSnapshot,
} from "./use-activity-setup";

/** What each choice records, for example; only a Mac tells the app where an
 *  open document is kept. */
const DETAILS_CHOICE_NOTES = {
  appNamesOnly: "choiceNotes.appNamesOnly",
  withDetails:
    DESKTOP_PLATFORM === "mac"
      ? "choiceNotes.withDetailsMac"
      : "choiceNotes.withDetailsPc",
} as const satisfies Record<DetailsChoice, string>;

type ScreenProps = {
  controls: ActivitySetupControls;
  snapshot: ActivitySetupSnapshot;
};

type ActivitySetupScreenBodyProps = ScreenProps & {
  /** Whether the details screen was answered during this setup. */
  detailsAnswer: DetailsAnswer;
  onDetailsAnswer: () => void;
  /** The permissions the details screen asks for. */
  permissions: readonly Permission[];
  /** The line under the first screen's title. */
  recordingBody: string;
  screen: ActivitySetupScreen;
};

/** One screen of the Activity step: its title, one plain line under it,
 *  and its choice, in the words Settings → Activity uses. */
export const ActivitySetupScreenBody = ({
  controls,
  detailsAnswer,
  onDetailsAnswer,
  permissions,
  recordingBody,
  screen,
  snapshot,
}: ActivitySetupScreenBodyProps) => {
  switch (screen) {
    case "recording":
      return <RecordingScreen body={recordingBody} />;
    case "details":
      return (
        <DetailsScreen
          answer={detailsAnswer}
          controls={controls}
          onAnswer={onDetailsAnswer}
          permissions={permissions}
          snapshot={snapshot}
        />
      );
    default:
      screen satisfies never;
      return panic("Unknown activity setup screen.");
  }
};

/** 1. What Activity records, keeps and sends; its Continue starts it. */
const RecordingScreen = ({ body }: { body: string }) => {
  const t = useTranslations("onboarding");
  return (
    <>
      <ActivityScene />
      <SetupHeading reason={body} title={t("howActivity")} />
      <ScreenContent>
        <ActivityExplainer />
      </ScreenContent>
    </>
  );
};

type DetailsScreenProps = ScreenProps & {
  answer: DetailsAnswer;
  onAnswer: () => void;
  permissions: readonly Permission[];
};

/** 2. App names only, or window titles and documents too: neither is
 *  chosen until the user picks one. With details, the Accessibility access
 *  a Mac needs to read them. */
const DetailsScreen = ({
  answer,
  controls,
  onAnswer,
  permissions,
  snapshot,
}: DetailsScreenProps) => {
  const t = useTranslations("onboarding.activitySetup.details");
  const activityT = useTranslations("activity");
  const saved = shownDetailsChoice(answer, snapshot.captureDetails);
  // The card and the picture answer the click at once; saving follows, and a
  // refused save puts both back.
  const [chosen, setChosen] = useState<DetailsChoice | null>(null);
  const shown = chosen ?? saved;
  const choose = async (choice: DetailsChoice) => {
    setChosen(choice);
    if (await controls.setCaptureDetails(DETAILS_CHOICE_CAPTURES[choice])) {
      onAnswer();
    }
    setChosen((current) => (current === choice ? null : current));
  };
  return (
    <>
      <WindowTitlesScene titles={shown !== "appNamesOnly"} />
      <SetupHeading reason={t("body")} title={t("title")} />
      <ScreenContent>
        <ChoiceGroup label={t("title")}>
          {DETAILS_CHOICES.map((choice) => (
            <ChoiceCard
              checked={shown === choice}
              description={t(DETAILS_CHOICE_NOTES[choice])}
              key={choice}
              onChoose={() => {
                void choose(choice);
              }}
              title={t(`choices.${choice}`)}
              value={choice}
            />
          ))}
        </ChoiceGroup>
        {permissions.length === 0 ? null : (
          <div className="bg-card overflow-hidden rounded-xl border">
            <PermissionsSection
              descriptions={{ accessibility: t("accessibility") }}
              only={permissions}
              window={DESKTOP_TELEMETRY_WINDOWS.onboarding}
            />
          </div>
        )}
        {shown === "withDetails" ? (
          <p className="text-muted-foreground text-sm">
            {snapshot.browserTitlesManaged
              ? activityT("browserTitlesManaged")
              : t("browsers")}
          </p>
        ) : null}
      </ScreenContent>
    </>
  );
};
