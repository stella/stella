import { useId } from "react";
import type { ReactElement } from "react";

import { panic } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ChoiceCard, ChoiceGroup } from "@stll/ui/setup-choice";
import { SetupHeading } from "@stll/ui/setup-frame";

import { usesComputer } from "../mainview/DictationCleanupPlace";
import {
  ChosenModelNote,
  ChosenModelNotes,
  CloudModelSelect,
  needsDisclosure,
  shownCloudModel,
  unavailableMessage,
} from "../mainview/DictationDestination";
import type { CloudModelOffer } from "../mainview/DictationDestination";
import { DictationInputFix } from "../mainview/DictationInputFix";
import { DictationMicrophoneChoice } from "../mainview/DictationMicrophone";
import { PermissionRowFrame } from "../mainview/PermissionRow";
import { PermissionsSection } from "../mainview/PermissionsSection";
import {
  dictationFailureText,
  namedDictationFailure,
} from "../shared/dictation-failure";
import { formatHoldKey } from "../shared/hold-key";
import type { Permission, PermissionRow } from "../shared/permissions";
import {
  DESKTOP_PLATFORM,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import { DESKTOP_TELEMETRY_WINDOWS } from "../telemetry/desktop-telemetry";
import type {
  DictationDestinationChoice,
  DictationSetupScreen,
} from "./dictation-setup-steps";
import { CleanupScene, SpeakScene, TranscriptionScene } from "./SetupScenes";
import { ScreenContent, SwitchCard } from "./SetupScreenParts";
import type { DictationControls, DictationSnapshot } from "./use-dictation";

const BYTES_PER_MEGABYTE = 1_000_000;
const PERCENT = 100;

type ScreenProps = {
  controls: DictationControls;
  snapshot: DictationSnapshot;
};

type TranscriptionProps = ScreenProps & {
  cloud: CloudModelOffer;
  /** The destination shown as chosen. */
  destination: DictationDestinationChoice;
};

/** One screen of the Dictation step: its title, one plain line under it,
 *  and its choice. */
export const DictationSetupScreenBody = ({
  cloud,
  controls,
  destination,
  permissions,
  screen,
  snapshot,
}: TranscriptionProps & {
  /** The permissions the microphone screen asks for. */
  permissions: readonly Permission[];
  screen: DictationSetupScreen;
}) => {
  switch (screen) {
    case "microphone":
      return (
        <MicrophoneScreen
          controls={controls}
          permissions={permissions}
          snapshot={snapshot}
        />
      );
    case "transcription":
      return (
        <TranscriptionScreen
          cloud={cloud}
          controls={controls}
          destination={destination}
          snapshot={snapshot}
        />
      );
    case "cleanup":
      return <CleanupScreen controls={controls} snapshot={snapshot} />;
    default:
      screen satisfies never;
      return panic("Unknown dictation setup screen.");
  }
};

/** The shortcut as this keyboard and platform write it. */
const useShortcut = (snapshot: DictationSnapshot) => {
  const dictationT = useTranslations("dictation");
  const locale = useLocale();
  const layout = useKeyboardLayout();
  return formatHoldKey({
    holdKey: snapshot.holdKey,
    keys: snapshot.keys,
    layout,
    locale,
    platform: DESKTOP_PLATFORM,
    right: (key: string) => dictationT("holdKey.right", { key }),
  });
};

/** 1. The microphone, then Accessibility on a Mac to type the text. */
const MicrophoneScreen = ({
  permissions,
  snapshot,
}: ScreenProps & { permissions: readonly Permission[] }) => {
  const t = useTranslations("onboarding");
  const dictationT = useTranslations("dictation");
  const shortcut = useShortcut(snapshot);
  const failure = namedDictationFailure(snapshot.failure);
  return (
    <>
      <SpeakScene />
      <SetupHeading
        reason={t("dictationSetup.microphone.body", { shortcut })}
        title={t("dictationSetup.microphone.title")}
      />
      <ScreenContent>
        <div className="bg-card overflow-hidden rounded-xl border empty:hidden">
          <PermissionsSection
            descriptions={{
              accessibility: t("dictationAccessibility"),
              microphone: t("dictationMicrophone"),
            }}
            // Once it may be used, its row says which one it is and tries it.
            granted={{
              microphone: (row, usual) => (
                <MicrophoneRow row={row} usual={usual} />
              ),
            }}
            only={permissions}
            window={DESKTOP_TELEMETRY_WINDOWS.onboarding}
          />
        </div>
        {snapshot.shortcutTaken ? (
          <p className="text-destructive-foreground text-sm">
            {dictationT("shortcutTaken", { shortcut })}
          </p>
        ) : null}
        {failure === null ? null : (
          <p className="text-destructive-foreground text-sm" role="status">
            {dictationT(dictationFailureText(failure), {
              device:
                snapshot.failureInputDevice ??
                dictationT("microphone.systemDefault"),
            })}
          </p>
        )}
        {failure === "microphone" ||
        failure === "microphoneSilent" ||
        failure === "nothingHeard" ||
        failure === "lidClosed" ? (
          // The same action the notice that reported it offers; keyed by
          // the failure, so a new one reads its action afresh.
          <DictationInputFix failure={failure} key={failure} />
        ) : null}
      </ScreenContent>
    </>
  );
};

/** The microphone dictation listens to, once it may be used: its name opens
 *  the list, and a test shows its level and whether stella hears you. The
 *  same choice as Settings. */
const MicrophoneRow = ({
  row,
  usual,
}: {
  row: PermissionRow;
  /** The permission's own row, until the microphones are read. */
  usual: ReactElement;
}) => {
  const id = useId();
  return (
    <DictationMicrophoneChoice
      fallback={usual}
      labelledBy={id}
      layout={({ message, meter, outcome, select, test }) => (
        <PermissionRowFrame
          actions={test}
          labelId={id}
          media="system"
          row={row}
        >
          {/* The level takes the name's line while the test runs, so the row
              keeps its height. */}
          {meter === null ? (
            select
          ) : (
            <div className="flex h-4 items-center gap-2">
              {meter}
              {outcome === "hearing" ? message : null}
            </div>
          )}
          {outcome !== null && outcome !== "hearing" ? message : null}
        </PermissionRowFrame>
      )}
      telemetryWindow={DESKTOP_TELEMETRY_WINDOWS.onboarding}
      variant="text"
    />
  );
};

/** 2. Where speech is transcribed: stella AI, or this computer. An account
 *  without stella AI sees this computer alone; one whose organization
 *  turned it off sees who decided. */
const TranscriptionScreen = ({
  cloud,
  controls,
  destination,
  snapshot,
}: TranscriptionProps) => {
  const t = useTranslations("onboarding.dictationSetup.transcription");
  const offersCloud = snapshot.cloudAccess !== "unavailable";
  return (
    <>
      <TranscriptionScene destination={destination} />
      <SetupHeading
        reason={offersCloud ? t("body") : t("bodyLocal")}
        title={offersCloud ? t("title") : t("titleLocal")}
      />
      <ScreenContent>
        <ChoiceGroup label={t("title")}>
          {offersCloud ? (
            <CloudChoice
              cloud={cloud}
              controls={controls}
              destination={destination}
              snapshot={snapshot}
            />
          ) : null}
          <ChoiceCard
            checked={destination === "local"}
            description={t("localBody")}
            details={
              // A model already here needs no line of its own.
              destination === "cloud" ||
              snapshot.model.status === "ready" ? undefined : (
                <LocalModel
                  controls={controls}
                  model={snapshot.model}
                  modelBytes={snapshot.modelBytes}
                />
              )
            }
            onChoose={() => {
              void controls.setDestination("local");
            }}
            title={t("localTitle")}
            value={"local" satisfies DictationDestinationChoice}
          />
        </ChoiceGroup>
      </ScreenContent>
    </>
  );
};

/** stella AI, on its own best model; Settings has the list of models. A
 *  model that has to be picked, or that sends speech out of the region or to
 *  a provider that keeps it, is named here. */
const CloudChoice = ({
  cloud,
  controls,
  destination,
  snapshot,
}: TranscriptionProps) => {
  const t = useTranslations("onboarding.dictationSetup.transcription");
  const onboardingT = useTranslations("onboarding");
  const destinationT = useTranslations("dictation.destination");
  const chosen = destination === "cloud";
  const locked = snapshot.cloudAccess === "managed";
  const model =
    cloud.offered === null
      ? null
      : shownCloudModel(
          cloud.offered,
          snapshot.cloudModel,
          snapshot.cloudModelUnreadable,
        );
  const details = () => {
    if (!chosen || cloud.offered === null) {
      return undefined;
    }
    if (model !== null && !needsDisclosure(model)) {
      return undefined;
    }
    return (
      <CloudModel
        chosen={model}
        controls={controls}
        models={cloud.offered.models}
        storedModel={snapshot.cloudModel}
      />
    );
  };
  /** What it means, unless something keeps it from being chosen: then why. */
  const description = () => {
    if (locked) {
      return onboardingT("setByOrganization");
    }
    if (cloud.reason !== null) {
      return destinationT(unavailableMessage(cloud.reason));
    }
    return model === null || model.retainsData
      ? destinationT("audioLeaves")
      : t("cloudBody");
  };
  return (
    <ChoiceCard
      checked={chosen}
      description={description()}
      details={details()}
      // Chosen only once its model is known; a choice already made stays
      // chosen, so it can be read.
      disabled={locked || (cloud.offered === null && !chosen)}
      locked={locked}
      onChoose={() => {
        void controls.setDestination("cloud");
      }}
      title={t("cloudTitle")}
      value={"cloud" satisfies DictationDestinationChoice}
    />
  );
};

type CloudModelProps = {
  /** Null while one has to be picked. */
  chosen: ReturnType<typeof shownCloudModel>;
  controls: DictationControls;
  models: NonNullable<CloudModelOffer["offered"]>["models"];
  storedModel: string | null;
};

const CloudModel = ({
  chosen,
  controls,
  models,
  storedModel,
}: CloudModelProps) => {
  const destinationT = useTranslations("dictation.destination");
  const labelId = useId();
  const noteId = useId();
  const regionId = useId();
  const warningId = useId();
  const hasNote =
    chosen !== null
      ? !chosen.retainsData && Boolean(chosen.provider)
      : storedModel !== null;
  const outsideRegion = chosen?.outsideRegion === true;
  const retains = chosen?.retainsData === true;
  const describedBy =
    [hasNote && noteId, outsideRegion && regionId, retains && warningId]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium" id={labelId}>
            {destinationT("model")}
          </p>
          {hasNote ? (
            <div id={noteId}>
              <ChosenModelNote chosen={chosen} cloudModel={storedModel} />
            </div>
          ) : null}
        </div>
        <CloudModelSelect
          chosen={chosen}
          {...(describedBy === undefined ? {} : { describedBy })}
          cloudModel={storedModel}
          labelledBy={labelId}
          models={models}
          onModelChange={(modelId) => {
            void controls.setCloudModel(modelId);
          }}
        />
      </div>
      <ChosenModelNotes
        chosen={chosen}
        regionId={regionId}
        warningId={warningId}
      />
    </div>
  );
};

type LocalModelProps = {
  controls: DictationControls;
  /** One already in place shows nothing. */
  model: Exclude<DictationSnapshot["model"], { status: "ready" }>;
  modelBytes: number;
};

/** The speech model this computer still needs: its size and download. */
const LocalModel = ({ controls, model, modelBytes }: LocalModelProps) => {
  const t = useTranslations("onboarding");
  const dictationT = useTranslations("dictation");
  const size = Math.round(modelBytes / BYTES_PER_MEGABYTE);
  if (model.status === "downloading") {
    const percent = Math.floor((model.received / model.total) * PERCENT);
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm tabular-nums" role="status">
          {t("dictationSetup.transcription.downloading", { percent })}
        </p>
        <div
          aria-hidden="true"
          className="bg-muted h-1.5 overflow-hidden rounded-full"
        >
          <div
            className="bg-foreground h-full rounded-full"
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>
    );
  }
  const download = (
    <Button
      className="shrink-0"
      onClick={() => {
        void controls.download();
      }}
      variant="outline"
    >
      {t("dictationSetup.transcription.downloadModel", { size })}
    </Button>
  );
  if (model.status === "missing") {
    return download;
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-muted-foreground text-sm">
        {dictationT("downloadFailed")}
      </p>
      {download}
    </div>
  );
};

/** 3. Whether AI cleans the text up before it is typed, and where the text
 *  goes for that. */
const CleanupScreen = ({ controls, snapshot }: ScreenProps) => {
  const t = useTranslations("onboarding.dictationSetup.cleanup");
  const dictationT = useTranslations("dictation");
  return (
    <>
      <CleanupScene cleanup={snapshot.cleanup} />
      <SetupHeading reason={t("body")} title={t("title")} />
      <ScreenContent>
        <SwitchCard
          checked={snapshot.cleanup}
          description={usesComputer(snapshot) ? t("computer") : t("cloud")}
          onChange={(enabled) => {
            void controls.setCleanup(enabled);
          }}
          title={dictationT("cleanup.title")}
        />
      </ScreenContent>
    </>
  );
};
