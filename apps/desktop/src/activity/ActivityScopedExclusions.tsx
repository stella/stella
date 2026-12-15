import { useId, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsPanel, SettingsRow, SettingsSection } from "@stll/ui/settings";

import { useSettingChanges } from "../shared/use-setting-changes";
import { calendarDate } from "./activity-logic";
import type {
  ActivityAppExclusion,
  ActivityScopedExclusion,
} from "./activity-types";

export const ActivityScopedExclusions = ({
  apps,
  date,
  rules,
  onSetRule,
}: {
  apps: readonly ActivityAppExclusion[];
  date: string;
  rules: readonly ActivityScopedExclusion[];
  onSetRule: (
    rule: ActivityScopedExclusion,
    enabled: boolean,
    onSuccess: () => void,
    onFailure: () => void,
  ) => void;
}) => {
  const t = useTranslations("activity");
  const settings = useTranslations("settings");
  const pickerId = useId();
  const keywordId = useId();
  const [pickedApp, setPickedApp] = useState<ActivityAppExclusion>();
  const [words, setWords] = useState("");
  const { act } = useSettingChanges<
    readonly ActivityScopedExclusion[],
    `rule:${string}`
  >(rules);
  const currentApp = apps.find(
    ({ identifier }) => identifier === pickedApp?.identifier,
  );
  const app = currentApp ?? pickedApp ?? apps.at(0);
  const choices =
    currentApp === undefined && pickedApp !== undefined
      ? [...apps, pickedApp]
      : apps;
  const keyword = words.trim();
  const change = (rule: ActivityScopedExclusion, enabled: boolean) => {
    setPickedApp(app);
    void act(
      `rule:${JSON.stringify([rule.app.identifier, rule.keyword])}`,
      async () =>
        await new Promise<boolean>((resolve) => {
          onSetRule(
            rule,
            enabled,
            () => {
              if (enabled) {
                // Only the words just added: the user may be typing more.
                setWords((current) =>
                  current.trim() === rule.keyword ? "" : current,
                );
              }
              resolve(true);
            },
            () => resolve(false),
          );
        }),
    );
  };
  if (app === undefined && rules.length === 0) {
    return null;
  }
  return (
    <SettingsSection
      description={t("scopedExclusionsDescription")}
      title={t("scopedExclusionsTitle")}
    >
      {rules.map((rule) => (
        <SettingsRow
          description={<bdi>{rule.keyword}</bdi>}
          key={JSON.stringify([rule.app.identifier, rule.keyword])}
          title={<bdi>{rule.app.name}</bdi>}
        >
          <Button onClick={() => change(rule, false)} variant="ghost">
            {t("scopedExclusionRemove")}
          </Button>
        </SettingsRow>
      ))}
      {app === undefined ? null : (
        <SettingsPanel>
          <Form
            density="compact"
            onSubmit={(event) => {
              event.preventDefault();
              if (keyword !== "") {
                change({ app, keyword }, true);
              }
            }}
          >
            {/* The app, the words and Add share a line while it has room;
             * Add stays at the end of the last line when they wrap. */}
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex min-w-32 grow basis-32 flex-col gap-1">
                <Label htmlFor={pickerId}>{settings("app")}</Label>
                <Select
                  onValueChange={(identifier) =>
                    setPickedApp(
                      choices.find(
                        (choice) => choice.identifier === identifier,
                      ),
                    )
                  }
                  value={app.identifier}
                >
                  <SelectTrigger className="w-full" id={pickerId}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {choices.map(({ identifier, name }) => (
                      <SelectItem key={identifier} value={identifier}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="flex min-w-32 grow basis-32 flex-col gap-1">
                <Label htmlFor={keywordId}>{t("scopedExclusionKeyword")}</Label>
                <Input
                  autoCapitalize="off"
                  autoComplete="off"
                  id={keywordId}
                  onChange={(event) => {
                    setPickedApp(app);
                    setWords(event.target.value);
                  }}
                  spellCheck={false}
                  value={words}
                />
              </div>
              <Button
                className="ms-auto"
                disabled={keyword === ""}
                disabledReason={t("scopedExclusionKeywordRequired")}
                type="submit"
                variant="outline"
              >
                {t("scopedExclusionAdd")}
              </Button>
            </div>
          </Form>
          {keyword === "" ? null : (
            <ScopedExclusionPreview
              app={app}
              date={date}
              key={JSON.stringify([date, app.identifier, keyword])}
              keyword={keyword}
            />
          )}
        </SettingsPanel>
      )}
    </SettingsSection>
  );
};

const PREVIEW_DELAY_MS = 250;

const ScopedExclusionPreview = ({
  app: { identifier, name },
  date,
  keyword,
}: ActivityScopedExclusion & { date: string }) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const [result, setResult] = useState<number | "failed" | null>(null);
  useExternalSyncEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      invoke<unknown>("activity_preview_scoped_exclusion", {
        app: { identifier, name },
        date,
        keyword,
      })
        .then((response) => {
          if (active) {
            setResult(
              typeof response === "number" &&
                Number.isSafeInteger(response) &&
                response >= 0
                ? response
                : "failed",
            );
          }
          return undefined;
        })
        .catch(() => {
          if (active) {
            setResult("failed");
          }
        });
    }, PREVIEW_DELAY_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [date, identifier, keyword, name]);

  let message = null;
  if (typeof result === "number") {
    message = t("scopedExclusionPreview", {
      date: format.dateTime(calendarDate(date), { dateStyle: "long" }),
      count: result,
    });
  } else if (result === "failed") {
    message = t("scopedExclusionPreviewFailed");
  }
  return (
    <p className="text-muted-foreground mt-2 text-xs" role="status">
      {message}
    </p>
  );
};
