import { Suspense, use, useState, useTransition } from "react";

import type { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import {
  DESKTOP_DICTATION_CLEANUP_STYLES,
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type {
  DesktopDictationCleanupStyle,
  DesktopDictationTranslationLanguage,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type { DesktopDictationModels } from "@stll/api-contract/desktop-dictation-transcription";
import { displayLanguageName } from "@stll/locales";
import type { DictationCitationForm } from "@stll/transcript/citations";
import { Button } from "@stll/ui/button";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { Text } from "@stll/ui/text";

import { DictationLearnedSetting } from "@/components/dictation-learned-setting";
import { PickerRow } from "@/components/picker-row";
import { SettingSwitch } from "@/components/setting-switch";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { CheckIcon, ChevronDownIcon } from "@/icons.gen";
import { deviceAccountStore } from "@/native/account-store";
import { DICTATION_ROUTE_AVAILABLE } from "@/native/dictation-device";
import {
  setKeyboardCloudModels,
  setKeyboardMicrophone,
} from "@/native/keyboard-dictation";
import type { ApiError } from "@/state/api-request";
import { readDictationModels } from "@/state/dictation";
import { classOf } from "@/state/dictation-fallback";
import type { ModelClass } from "@/state/dictation-fallback";
import {
  DEFAULT_DICTATION_PREFERENCES,
  needsModelPicker,
  shownModel,
  writeDictationPreferences,
} from "@/state/dictation-preferences";
import type {
  DictationMicrophone,
  DictationPreferences,
} from "@/state/dictation-preferences";
import {
  pullDictationPreferences,
  pushDictationPreferences,
} from "@/state/dictation-preferences-sync";
import { useUiColors } from "@/theme";

/**
 * How this account dictates on this phone: the model, with where it runs and
 * whether its provider keeps the audio said beside it, whether stella AI
 * tidies the text (and while it does, in which style and language),
 * whether dictated legal citations are written in citation form, and
 * whether the iPhone's own microphone records. All are kept on the phone,
 * so the choice shows what was written, not what was tapped.
 */
export const DictationSetting = ({
  session,
  source,
}: {
  session: StoredSession;
  source: AccessTokenSource;
}) => {
  const read = async () =>
    (
      await pullDictationPreferences({
        account: session,
        fetch,
        source,
        store: deviceAccountStore,
      })
    ).unwrapOr(DEFAULT_DICTATION_PREFERENCES);
  const [stored, setStored] = useState(read);
  const [models] = useState(
    async () => await readDictationModels({ fetch, source }),
  );
  const [saving, startSaving] = useTransition();

  const save = (
    change: (current: DictationPreferences) => DictationPreferences,
  ) => {
    startSaving(async () => {
      const current = await stored;
      const updated = change(current);
      await writeDictationPreferences(
        deviceAccountStore,
        session,
        updated,
      ).catch(() => undefined);
      const synced = await pushDictationPreferences({
        account: session,
        fetch,
        local: updated,
        source,
        store: deviceAccountStore,
      }).catch(() => updated);
      setStored(Promise.resolve(synced));
    });
  };

  return (
    <View>
      <Suspense fallback={null}>
        <DictationChoices
          disabled={saving}
          models={models}
          onCitations={(citations) => {
            save((current) => ({ ...current, citations }));
          }}
          onCleanup={(cleanup) => {
            save((current) => ({ ...current, cleanup }));
          }}
          onEnabled={(enabled) => {
            save((current) => ({ ...current, enabled }));
          }}
          onMicrophone={(microphone) => {
            setKeyboardMicrophone(microphone);
            save((current) => ({ ...current, microphone }));
          }}
          onModel={(modelId, modelClass) => {
            void (async () => {
              const offered = await models;
              if (offered.isOk()) {
                setKeyboardCloudModels(
                  offered.value.models.map(({ displayName, id }) => ({
                    id,
                    label: displayName,
                  })),
                  modelId,
                );
              }
            })();
            save((current) => ({ ...current, modelId, modelClass }));
          }}
          onStyle={(style) => {
            save((current) => ({ ...current, style }));
          }}
          onTranslateTo={(translateTo) => {
            save((current) => ({ ...current, translateTo }));
          }}
          stored={stored}
        />
      </Suspense>
      <DictationLearnedSetting session={session} source={source} />
    </View>
  );
};

const STYLE_KEYS = {
  polished: {
    title: "dictationStylePolished",
    hint: "dictationStylePolishedHint",
  },
  casual: { title: "dictationStyleCasual", hint: "dictationStyleCasualHint" },
  notes: { title: "dictationStyleNotes", hint: "dictationStyleNotesHint" },
  verbatim: {
    title: "dictationStyleVerbatim",
    hint: "dictationStyleVerbatimHint",
  },
} as const satisfies Record<
  DesktopDictationCleanupStyle,
  { title: string; hint: string }
>;

type ChoiceRow<T> = {
  readonly id: T;
  readonly title: string;
  readonly notes: readonly string[];
};

/** A card of rows of which one is picked, the way the model is picked. */
const ChoiceRows = <T extends string | null>({
  disabled,
  onPick,
  rows,
  selected,
}: {
  disabled: boolean;
  onPick: (id: T) => void;
  rows: readonly ChoiceRow<T>[];
  selected: T;
}) => {
  const ui = useUiColors();
  return (
    <View className="border-border bg-card rounded-xl border px-3">
      {rows.map((row, index) => (
        <PickerRow
          accessibilityRole="radio"
          accessibilityState={{ selected: row.id === selected, disabled }}
          disabled={disabled}
          key={row.id ?? "none"}
          onPress={() => {
            onPick(row.id);
          }}
          last={index === rows.length - 1}
        >
          <View className="flex-1 gap-0.5">
            <Text numberOfLines={1} variant="rowTitle">
              {row.title}
            </Text>
            {row.notes.length === 0 ? null : (
              <Text variant="caption">{row.notes.join(" · ")}</Text>
            )}
          </View>
          {row.id === selected ? (
            <CheckIcon color={ui.foreground} size={18} />
          ) : null}
        </PickerRow>
      ))}
    </View>
  );
};

const DictationChoices = ({
  disabled,
  models,
  onCitations,
  onCleanup,
  onEnabled,
  onMicrophone,
  onModel,
  onStyle,
  onTranslateTo,
  stored,
}: {
  disabled: boolean;
  models: Promise<Result<DesktopDictationModels, ApiError>>;
  onCitations: (citations: DictationCitationForm) => void;
  onCleanup: (cleanup: boolean) => void;
  onEnabled: (enabled: boolean) => void;
  onMicrophone: (microphone: DictationMicrophone) => void;
  onModel: (modelId: string | null, modelClass: ModelClass | null) => void;
  onStyle: (style: DesktopDictationCleanupStyle) => void;
  onTranslateTo: (
    translateTo: DesktopDictationTranslationLanguage | null,
  ) => void;
  stored: Promise<DictationPreferences>;
}) => {
  const t = useTranslations("settings");
  const preferences = use(stored);
  const offered = use(models);
  return (
    <>
      <SettingSwitch
        title={t("dictationEnabled")}
        detail={t("dictationEnabledHint")}
        checked={preferences.enabled}
        disabled={disabled}
        onCheckedChange={onEnabled}
      />
      {preferences.enabled ? (
        <>
          <TranscriptionSetting
            preferences={preferences}
            offered={offered}
            disabled={disabled}
            onModel={onModel}
          />
          <SettingSwitch
            title={t("dictationCleanup")}
            detail={t("dictationCleanupHint")}
            checked={preferences.cleanup}
            disabled={disabled}
            onCheckedChange={onCleanup}
          />
          {preferences.cleanup ? (
            <>
              <View className="px-1 pt-2">
                <Text variant="rowTitle">{t("dictationStyle")}</Text>
              </View>
              <ChoiceRows
                disabled={disabled}
                onPick={onStyle}
                rows={DESKTOP_DICTATION_CLEANUP_STYLES.map((style) => ({
                  id: style,
                  title: t(STYLE_KEYS[style].title),
                  notes: [t(STYLE_KEYS[style].hint)],
                }))}
                selected={preferences.style}
              />
              <View className="px-1 pt-2">
                <Text variant="rowTitle">{t("dictationTranslate")}</Text>
              </View>
              <ChoiceRows
                disabled={disabled}
                onPick={onTranslateTo}
                rows={[
                  { id: null, title: t("dictationTranslateOff"), notes: [] },
                  // Each language by its own name, as language pickers show
                  // them, so the speaker finds theirs whatever the app's language.
                  ...DESKTOP_DICTATION_TRANSLATION_LANGUAGES.map(
                    (language) => ({
                      id: language,
                      title: displayLanguageName(language),
                      notes: [],
                    }),
                  ),
                ]}
                selected={preferences.translateTo}
              />
              <View className="px-1">
                <Text variant="caption">{t("dictationTranslateHint")}</Text>
              </View>
            </>
          ) : null}
          <SettingSwitch
            title={t("dictationCitations")}
            detail={t("dictationCitationsHint")}
            checked={preferences.citations === "written"}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onCitations(checked ? "written" : "as-dictated")
            }
          />
          {DICTATION_ROUTE_AVAILABLE ? (
            <SettingSwitch
              title={t("dictationBuiltInMicrophone")}
              detail={t("dictationBuiltInMicrophoneHint")}
              checked={preferences.microphone === "built-in"}
              disabled={disabled}
              onCheckedChange={(checked) =>
                onMicrophone(checked ? "built-in" : "system")
              }
            />
          ) : null}
        </>
      ) : null}
    </>
  );
};

const TranscriptionSetting = ({
  preferences,
  offered,
  disabled,
  onModel,
}: {
  preferences: DictationPreferences;
  offered: Result<DesktopDictationModels, ApiError>;
  disabled: boolean;
  onModel: (modelId: string | null, modelClass: ModelClass | null) => void;
}) => {
  const t = useTranslations("settings");
  const ui = useUiColors();
  const automatic = useTranslations("keyboard")("languageAuto");
  const [choosing, setChoosing] = useState(false);
  const list = offered.isOk() ? offered.value.models : [];
  // A picked model with no row, the list unreadable or the model withdrawn,
  // is still what a dictation names, so it keeps a row of its own, named by
  // its id; a withdrawn one says so until another is picked.
  const { selected, standing } = shownModel(
    preferences,
    offered.isOk() ? list : null,
  );
  const defaultId = offered.isOk() ? offered.value.defaultModelId : null;
  const defaultName = list.find((model) => model.id === defaultId)?.displayName;
  const effective = selected ?? defaultId;
  const active = list.find((model) => model.id === effective);
  let modelNote = offered.isOk() ? null : t("dictationModelsUnavailable");
  if (standing === "withdrawn") {
    modelNote = t("dictationModelWithdrawnHint");
  }
  const pickable = needsModelPicker(list, defaultId, selected);
  const automaticDetail =
    defaultName === undefined || !pickable
      ? t("dictationModelHint")
      : t("dictationAutomaticHint", { model: defaultName });
  const rows = [
    {
      id: null,
      title: automatic,
      notes: [],
      modelClass: null,
    },
    ...list.map((model) => ({
      id: model.id,
      title: model.displayName,
      modelClass: classOf(model),
      notes: [
        ...(model.provider === undefined ? [] : [model.provider]),
        ...(model.outsideRegion === true
          ? [t("dictationModelOutsideRegion")]
          : []),
        ...(model.retainsData === true ? [t("dictationModelRetainsData")] : []),
      ],
    })),
    ...(standing !== "listed" && selected !== null
      ? [
          {
            id: selected,
            title: selected,
            notes:
              standing === "withdrawn" ? [t("dictationModelWithdrawn")] : [],
            modelClass: preferences.modelClass,
          },
        ]
      : []),
  ];

  const current = rows.find((row) => row.id === selected);
  const title = current?.title ?? automatic;
  const single = rows.find((row) => row.id === effective);
  const shown = single?.title ?? title;
  return (
    <View className="border-border border-b py-2">
      <DottedDetail
        title={t("dictationTranscription")}
        detail={automaticDetail}
        trailing={
          pickable ? (
            <Button
              variant="plain"
              className="min-h-11 max-w-full min-w-11 flex-row items-center justify-end gap-1"
              accessibilityLabel={t("dictationTranscription")}
              accessibilityValue={{ text: title }}
              accessibilityState={{ expanded: choosing }}
              onPress={() => setChoosing(!choosing)}
              disabled={disabled}
            >
              <Text variant="label" className="shrink">
                {title}
              </Text>
              <ChevronDownIcon color={ui.mutedForeground} size={16} />
            </Button>
          ) : (
            <Text variant="label" className="shrink">
              {shown}
            </Text>
          )
        }
      >
        {t("dictationTranscription")}
      </DottedDetail>
      {!choosing && active?.outsideRegion === true ? (
        <Text variant="caption">{t("dictationModelOutsideRegion")}</Text>
      ) : null}
      {pickable && choosing ? (
        <View accessibilityRole="radiogroup">
          {rows.map((row, index) => (
            <PickerRow
              accessibilityRole="radio"
              accessibilityState={{
                selected: row.id === selected,
                disabled,
              }}
              disabled={disabled}
              key={row.id ?? "default"}
              onPress={() => {
                setChoosing(false);
                onModel(row.id, row.modelClass);
              }}
              last={index === rows.length - 1}
            >
              <View className="flex-1 gap-0.5">
                <Text variant="rowTitle">{row.title}</Text>
                {row.notes.length === 0 ? null : (
                  <View className="flex-row items-center gap-2">
                    {row.modelClass?.retainsData === true ? (
                      <View className="bg-warning size-2 rounded-full" />
                    ) : null}
                    <Text className="flex-1" variant="caption">
                      {row.notes.join(" · ")}
                    </Text>
                  </View>
                )}
              </View>
              {row.id === selected ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </PickerRow>
          ))}
        </View>
      ) : null}
      <AudioStorageNote active={active} choosing={choosing} />
      {modelNote === null ? null : <Text variant="caption">{modelNote}</Text>}
    </View>
  );
};

const AudioStorageNote = ({
  active,
  choosing,
}: {
  active: DesktopDictationModels["models"][number] | undefined;
  choosing: boolean;
}) => {
  const t = useTranslations("settings");
  if (active === undefined) {
    return null;
  }
  if (active.retainsData !== true) {
    return choosing ? null : (
      <Text variant="caption">{t("dictationAudioStorage")}</Text>
    );
  }
  const provider = active.provider ?? active.displayName;
  return (
    <View accessibilityRole="alert" className="flex-row items-start gap-2">
      <View className="bg-warning mt-5 size-2 rounded-full" />
      <View className="flex-1">
        <DottedDetail
          title={t("dictationRetainsTitle", { provider })}
          detail={t("dictationModelRetainsWarning", { provider })}
        >
          {t("dictationRetainsTitle", { provider })}
        </DottedDetail>
      </View>
    </View>
  );
};
