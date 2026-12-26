import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import { TIME_ENTRY_NARRATIVE_MAX_LENGTH } from "@stll/api-contract/billing";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { useLatestCallback } from "@stll/ui/effects";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import { AiRewriteControl } from "@/components/ai-rewrite-control";
import { SavedTimeNarratives } from "@/components/billing/saved-time-narratives";
import { StoredNow } from "@/components/billing/stored-now";
import type { StoredChange } from "@/components/billing/stored-now.logic";
import type { useBlockingSubmission } from "@/components/blocking-form";
import type { LanguagePickerOption } from "@/i18n/language-picker-options.logic";
import {
  languagePickerOptions,
  languagePickerTag,
  matchesLanguagePickerOption,
  selectedLanguagePickerOption,
} from "@/i18n/language-picker-options.logic";
import { useMessageLocale } from "@/i18n/message-locale";
import { harnessName } from "@/lib/ai-execution/harness-name";
import { useAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { polishTimeEntryNarrative } from "@/lib/workspaces/time-entries-api";

type TimeEntryNarrativeFieldProps = {
  languagePicker?: ReturnType<
    ReturnType<typeof useBlockingSubmission>["picker"]
  >;
  id: string;
  onChange: (value: string) => void;
  onLanguageChange: (language: string | null) => void;
  narrativeLanguage: string | null;
  rows?: number | undefined;
  required?: boolean;
  /** What someone else stored in a field changed here too. */
  storedLanguage?: StoredChange | undefined;
  storedNarrative?: StoredChange | undefined;
  value: string;
  workspaceId: string;
};

/** One narrative field for every time-entry form, including its safe AI polish. */
export const TimeEntryNarrativeField = ({
  id,
  languagePicker,
  onChange,
  onLanguageChange,
  narrativeLanguage,
  rows = 4,
  required = true,
  storedLanguage,
  storedNarrative,
  value,
  workspaceId,
}: TimeEntryNarrativeFieldProps) => {
  const tAi = useTranslations("ai");
  const tBilling = useTranslations("billing");
  const tCommon = useTranslations("common");
  const t = useTranslations();
  const locale = useMessageLocale();
  const analytics = useAnalytics();
  const [isPolishing, setIsPolishing] = useState(false);
  // The harness that wrote the narrative shown, when the member's computer
  // did; cleared once the member edits it.
  const [polishedOn, setPolishedOn] = useState<AgentHarness | null>(null);
  const getLatestValue = useLatestCallback(() => value);
  // The language saved when the form opened stays pickable after the member
  // switches away from it, so an out-of-list language can be chosen again.
  const [savedLanguage] = useState(narrativeLanguage);
  const languageOptions = languagePickerOptions({
    displayLocale: locale,
    keep: [savedLanguage, narrativeLanguage],
  });
  const selectedLanguage = selectedLanguagePickerOption(
    languageOptions,
    narrativeLanguage,
  );

  const polishNarrative = async (instruction: string) => {
    const baseline = getLatestValue();
    const narrative = baseline.trim();
    if (narrative.length === 0 || isPolishing) {
      return;
    }

    setIsPolishing(true);
    const requestResult = await Result.tryPromise(
      async () =>
        await polishTimeEntryNarrative({ instruction, narrative, workspaceId }),
    );
    setIsPolishing(false);

    if (Result.isError(requestResult)) {
      analytics.captureError(requestResult.error, {
        fingerprintKey: "TimeEntryNarrativeField.polishNarrative:failure",
        scope: {
          type: "handler",
          handlerId: "TimeEntryNarrativeField.polishNarrative:failure",
        },
      });
      notifyUserError(requestResult.error, tAi("editWithAI"), {
        description: userErrorFromThrown(
          requestResult.error,
          tCommon("unexpectedError"),
        ),
      });
      return;
    }

    if (getLatestValue() !== baseline) {
      stellaToast.add({
        type: "info",
        title: tAi("rewriteDraftChanged"),
      });
      return;
    }

    onChange(requestResult.value.narrative);
    const { ranOn } = requestResult.value;
    setPolishedOn(ranOn.target === "desktop" ? ranOn.harness : null);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <div className="flex min-h-8 items-center justify-between gap-2">
          <Label htmlFor={id}>{tCommon("description")}</Label>
          <div className="flex items-center gap-1">
            <SavedTimeNarratives
              narrative={value}
              narrativeLanguage={narrativeLanguage}
              onSelect={(selectedNarrative, language) => {
                setPolishedOn(null);
                onChange(selectedNarrative);
                onLanguageChange(language);
              }}
            />
            <AiRewriteControl
              disabled={value.trim().length === 0}
              disabledReason={tBilling("enterNarrative")}
              isPending={isPolishing}
              onRewrite={(instruction) => {
                detached(
                  polishNarrative(instruction),
                  "time-entry-narrative-field.polish-narrative",
                );
              }}
            />
          </div>
        </div>
        <Textarea
          id={id}
          maxLength={TIME_ENTRY_NARRATIVE_MAX_LENGTH}
          onChange={(event) => {
            setPolishedOn(null);
            onChange(event.currentTarget.value);
          }}
          placeholder={tBilling("narrativePlaceholder")}
          required={required}
          rows={rows}
          value={value}
        />
        <StoredNow change={storedNarrative} />
        {polishedOn === null ? null : (
          <p className="text-muted-foreground text-2xs">
            {tAi("ranOnYourComputer", { harness: harnessName(polishedOn) })}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-language`}>{tCommon("language")}</Label>
        <Combobox<LanguagePickerOption>
          {...languagePicker}
          autoHighlight
          filter={matchesLanguagePickerOption}
          isItemEqualToValue={(a, b) => a.code === b.code}
          items={languageOptions}
          itemToStringLabel={(item) => item.label}
          onValueChange={(option) => onLanguageChange(option?.code ?? null)}
          value={selectedLanguage}
        >
          <ComboboxInput
            id={`${id}-language`}
            placeholder={t("translate.dialog.selectPlaceholder")}
            showClear
            triggerLabel={t("common.showOptions")}
            clearLabel={t("common.clearSelection")}
          />
          <ComboboxPopup>
            <ComboboxList>
              {(item: LanguagePickerOption) => (
                <ComboboxItem key={item.code} value={item}>
                  {item.label}
                  <span className="text-muted-foreground ms-2">
                    {languagePickerTag(item.code)}
                  </span>
                </ComboboxItem>
              )}
            </ComboboxList>
            <ComboboxEmpty>
              {t("translate.dialog.noLanguagesFound")}
            </ComboboxEmpty>
          </ComboboxPopup>
        </Combobox>
        <StoredNow change={storedLanguage} />
      </div>
    </div>
  );
};
