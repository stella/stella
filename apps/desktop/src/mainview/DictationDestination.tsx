import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Badge } from "@stll/ui/badge";
import { useExternalSyncEffect } from "@stll/ui/effects";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";

import { AudioRetentionWarning } from "../shared/AudioRetentionWarning";
import { DictationDetail } from "./DictationDetail";

export type DictationDestinationValue = "local" | "cloud";

type CloudModel = {
  displayName: string;
  id: string;
  /** Who runs the model; absent from older APIs. */
  provider?: string | null;
  /** The model processes audio outside the organization's region. */
  outsideRegion?: boolean;
  /** The provider keeps the audio and transcript: its account has no zero
   *  data retention. */
  retainsData?: boolean;
};

type CloudModels = {
  defaultModelId: string | null;
  models: CloudModel[];
  unavailable: "provider" | "region" | null;
};

type ModelsState =
  | { status: "loading" }
  | { status: "failed" }
  | { models: CloudModels; status: "loaded" };

const isCloudModels = (value: unknown): value is CloudModels =>
  typeof value === "object" &&
  value !== null &&
  "models" in value &&
  Array.isArray(value.models) &&
  "defaultModelId" in value &&
  "unavailable" in value;

const DESTINATIONS = [
  "local",
  "cloud",
] as const satisfies readonly DictationDestinationValue[];

/** The region's stella AI models as the destination choice reads them:
 *  the models on offer, or why there are none. */
export type CloudModelOffer = {
  /** Null while loading, or when stella AI is not offered. */
  offered: CloudModels | null;
  /** Why stella AI is not offered; null while loading or when it is. */
  reason: "provider" | "region" | "unavailable" | null;
};

/** Reads the region's stella AI models once. */
export const useCloudModels = (grant: number | null = 0): CloudModelOffer => {
  const [answer, setAnswer] = useState<{
    grant: number;
    value: ModelsState;
  } | null>(null);
  const models: ModelsState =
    answer?.grant === grant ? answer.value : { status: "loading" };

  useExternalSyncEffect(() => {
    if (grant === null) {
      return undefined;
    }
    let disposed = false;
    // A named function, not one invoked in place: an inline call is read as
    // running before the cleanup below can ever set `disposed`.
    const load = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("dictation_get_cloud_models"),
      );
      if (disposed) {
        return;
      }
      setAnswer({
        grant,
        value:
          Result.isOk(result) && isCloudModels(result.value)
            ? { status: "loaded", models: result.value }
            : { status: "failed" },
      });
    };
    void load();
    return () => {
      disposed = true;
    };
  }, [grant]);

  const offered =
    models.status === "loaded" &&
    models.models.unavailable === null &&
    models.models.models.length > 0
      ? models.models
      : null;
  if (models.status === "loading" || offered !== null) {
    return { offered, reason: null };
  }
  if (models.status === "loaded" && models.models.unavailable === "provider") {
    return { offered, reason: "provider" };
  }
  return {
    offered,
    reason: models.status === "loaded" ? "region" : "unavailable",
  };
};

/** The message key under `dictation.destination` for why stella AI is not
 *  offered. */
export const unavailableMessage = (
  reason: NonNullable<CloudModelOffer["reason"]>,
) => {
  switch (reason) {
    case "provider":
      return "unavailableProvider";
    case "region":
      return "unavailableRegion";
    case "unavailable":
      return "unavailable";
    default:
      reason satisfies never;
      return panic("Unknown stella AI unavailability.");
  }
};

/** The model shown as chosen: the stored one; none while the stored one is
 *  no longer offered, which stays the choice until another is picked; with
 *  none stored, the region's default, else the first on offer. A model
 *  whose provider keeps the audio is shown only once picked, never as the
 *  fallback for a missing choice. */
export const shownCloudModel = (
  offered: CloudModels,
  cloudModel: string | null,
  cloudModelUnreadable = false,
): CloudModel | null => {
  // A stored choice that cannot be read is no choice to show: the speaker
  // picks one, and the default is not presented as if chosen.
  if (cloudModelUnreadable) {
    return null;
  }
  if (cloudModel !== null) {
    return offered.models.find(({ id }) => id === cloudModel) ?? null;
  }
  return (
    offered.models.find(
      ({ id, retainsData }) =>
        id === offered.defaultModelId && retainsData !== true,
    ) ??
    offered.models.find(({ retainsData }) => retainsData !== true) ??
    null
  );
};

/** Whether stella AI may be suggested to someone who has not chosen yet: a
 *  model is known that needs nothing said about it first, because it stays in
 *  the organization's region and its provider keeps no audio. */
export const suggestsCloud = (
  offered: CloudModels | null,
  cloudModel: string | null,
  cloudModelUnreadable = false,
): boolean => {
  if (offered === null) {
    return false;
  }
  const model = shownCloudModel(offered, cloudModel, cloudModelUnreadable);
  return model !== null && !needsDisclosure(model);
};

/** The model sends speech out of the region, or its provider keeps it. */
export const needsDisclosure = ({ outsideRegion, retainsData }: CloudModel) =>
  outsideRegion === true || retainsData === true;

/** Where dictation is transcribed: this computer (the default) or stella AI,
 *  with a model the organization's region offers. stella AI is offered only
 *  when the region has a model, and says why otherwise. Renders the rows of
 *  the Transcription group. */
export const DictationDestination = ({
  cloudModel,
  chosen,
  offer,
  destination,
  onDestinationChange,
  onModelChange,
}: {
  cloudModel: string | null;
  chosen: CloudModel | null;
  offer: CloudModelOffer;
  destination: DictationDestinationValue;
  onDestinationChange: (destination: DictationDestinationValue) => void;
  onModelChange: (modelId: string) => void;
}) => {
  const t = useTranslations("dictation.destination");
  const { offered, reason } = offer;
  const label = (value: DictationDestinationValue) =>
    value === "local" ? t("local") : t("cloud");
  const destinationIds = settingsRowIds("dictation-destination");
  const modelIds = settingsRowIds("dictation-cloud-model");

  const retains = chosen?.retainsData === true;
  const outsideRegion = chosen?.outsideRegion === true;
  const hasDescription =
    chosen !== null
      ? !retains && Boolean(chosen.provider)
      : cloudModel !== null;
  const showDetail = destination === "local" || (chosen !== null && !retains);
  const reasonId = "dictation-destination-unavailable";
  const regionId = "dictation-cloud-model-region";
  const warningId = "dictation-cloud-model-warning";
  const modelDescribedBy =
    [
      hasDescription && modelIds.description,
      outsideRegion && regionId,
      retains && warningId,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <>
      <SettingsRow
        description={destination === "cloud" ? t("audioLeaves") : undefined}
        footer={
          reason === null ? null : (
            <span
              className="text-muted-foreground text-xs"
              id={reasonId}
              role="note"
            >
              {t(unavailableMessage(reason))}
            </span>
          )
        }
        id="dictation-destination"
        title={
          showDetail ? (
            <DictationDetail
              title={t("title")}
              detail={
                destination === "cloud"
                  ? t("cloudDescription")
                  : t("localDescription")
              }
              descriptionId="dictation-destination-detail"
            />
          ) : (
            t("title")
          )
        }
      >
        <ToggleGroup
          aria-describedby={[
            showDetail
              ? "dictation-destination-detail"
              : destinationIds.description,
            reason !== null && reasonId,
          ]
            .filter(Boolean)
            .join(" ")}
          aria-labelledby={destinationIds.label}
          onValueChange={(values) => {
            // The pressed item can be clicked off; one is always chosen.
            const next = values.at(0);
            if (next !== undefined && next !== destination) {
              onDestinationChange(next);
            }
          }}
          size="sm"
          value={[destination]}
        >
          {DESTINATIONS.map((value) => (
            <ToggleGroupItem
              disabled={
                value === "cloud" && offered === null && destination !== "cloud"
              }
              key={value}
              value={value}
            >
              {label(value)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </SettingsRow>
      {destination === "cloud" && offered !== null && (
        <SettingsRow
          description={
            hasDescription ? (
              <ChosenModelNote chosen={chosen} cloudModel={cloudModel} />
            ) : undefined
          }
          footer={
            outsideRegion || retains ? (
              <ChosenModelNotes
                chosen={chosen}
                regionId={regionId}
                warningId={warningId}
              />
            ) : null
          }
          id="dictation-cloud-model"
          title={t("model")}
        >
          <CloudModelSelect
            {...(modelDescribedBy === undefined
              ? {}
              : { describedBy: modelDescribedBy })}
            chosen={chosen}
            cloudModel={cloudModel}
            labelledBy={modelIds.label}
            models={offered.models}
            onModelChange={onModelChange}
          />
        </SettingsRow>
      )}
    </>
  );
};

/** Beside the model choice: the provider badge when no retention warning
 *  already names it, or, while the stored model is no longer offered, that
 *  another has to be picked. */
export const ChosenModelNote = ({
  chosen,
  cloudModel,
}: {
  chosen: CloudModel | null;
  cloudModel: string | null;
}) => {
  const t = useTranslations("dictation.destination");
  if (chosen !== null) {
    if (chosen.retainsData || !chosen.provider) {
      return null;
    }
    return (
      <span className="mt-1 flex flex-wrap gap-1.5">
        <Badge>{chosen.provider}</Badge>
      </span>
    );
  }
  return cloudModel === null ? null : (
    <span className="text-muted-foreground block text-xs" role="note">
      {t("modelWithdrawn")}
    </span>
  );
};

/** Below the model choice: whether the chosen model leaves the region, and
 *  whether its provider keeps the audio, together as one quiet group. */
export const ChosenModelNotes = ({
  chosen,
  regionId,
  warningId,
}: {
  chosen: CloudModel | null;
  regionId: string;
  warningId: string;
}) => {
  const t = useTranslations("dictation.destination");
  if (chosen === null) {
    return null;
  }
  const outsideRegion = chosen.outsideRegion === true;
  const retainsData = chosen.retainsData === true;
  if (!outsideRegion && !retainsData) {
    return null;
  }
  return (
    <div className="flex flex-col gap-1">
      {outsideRegion ? (
        <p className="text-muted-foreground text-xs" id={regionId}>
          {t("outsideRegion")}
        </p>
      ) : null}
      {retainsData ? (
        <AudioRetentionWarning id={warningId} model={chosen} />
      ) : null}
    </div>
  );
};

/** The stella AI model list: each named with who runs it, whether it
 *  leaves the region and whether its provider keeps the audio. */
export const CloudModelSelect = ({
  describedBy,
  chosen,
  cloudModel,
  labelledBy,
  models,
  onModelChange,
}: {
  chosen: CloudModel | null;
  cloudModel: string | null;
  describedBy?: string;
  labelledBy: string;
  models: readonly CloudModel[];
  onModelChange: (modelId: string) => void;
}) => {
  const t = useTranslations("dictation.destination");
  const modelLabel = ({
    displayName,
    outsideRegion,
    provider,
    retainsData,
  }: CloudModel) =>
    [
      displayName,
      provider,
      outsideRegion === true ? t("outsideRegion") : null,
      retainsData === true ? t("retainsData") : null,
    ]
      .filter((part): part is string => typeof part === "string" && part !== "")
      .join(" · ");
  return (
    <Select
      onValueChange={(value) => {
        // Compared with what is stored, not what is shown: the shown
        // default of a missing or stale choice is kept once picked.
        if (typeof value === "string" && value !== cloudModel) {
          onModelChange(value);
        }
      }}
      value={chosen?.id ?? null}
    >
      <SelectTrigger
        aria-describedby={describedBy}
        aria-labelledby={labelledBy}
        className="w-44"
      >
        <SelectValue>
          {(value: unknown) =>
            models.find(({ id }) => id === value)?.displayName ??
            t("chooseModel")
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {models.map((model) => (
          <SelectItem key={model.id} value={model.id}>
            {modelLabel(model)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};
