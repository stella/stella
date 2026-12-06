import { useId, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  List,
  ListGroup,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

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
  const titleId = useId();
  const pickerId = useId();
  const keywordId = useId();
  const [pickedApp, setPickedApp] = useState<ActivityAppExclusion>();
  const [words, setWords] = useState("");
  const [pending, setPending] = useState(false);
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
    setPending(true);
    onSetRule(
      rule,
      enabled,
      () => {
        setPending(false);
        if (enabled) {
          setWords("");
        }
      },
      () => setPending(false),
    );
  };
  if (app === undefined && rules.length === 0) {
    return null;
  }
  return (
    <ListGroup aria-labelledby={titleId}>
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle id={titleId}>
            {t("scopedExclusionsTitle")}
          </ListGroupTitle>
          <ListGroupDescription>
            {t("scopedExclusionsDescription")}
          </ListGroupDescription>
        </ListGroupHeading>
      </ListGroupHeader>
      {rules.length > 0 ? (
        <List aria-labelledby={titleId}>
          {rules.map((rule) => (
            <ListItem key={JSON.stringify([rule.app.identifier, rule.keyword])}>
              <ListItemContent>
                <ListItemTitle>{rule.app.name}</ListItemTitle>
                <ListItemDescription>
                  <bdi>{rule.keyword}</bdi>
                </ListItemDescription>
              </ListItemContent>
              <ListItemActions>
                <Button
                  disabled={pending}
                  disabledReason={t("savingCapturePreference")}
                  onClick={() => change(rule, false)}
                  variant="ghost"
                >
                  {t("scopedExclusionRemove")}
                </Button>
              </ListItemActions>
            </ListItem>
          ))}
        </List>
      ) : null}
      {app === undefined ? null : (
        <Form
          density="compact"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending && keyword !== "") {
              change({ app, keyword }, true);
            }
          }}
        >
          <div className="flex flex-wrap gap-2">
            <div className="flex min-w-32 grow basis-32 flex-col gap-1">
              <Label htmlFor={pickerId}>{settings("app")}</Label>
              <Select
                disabled={pending}
                onValueChange={(identifier) =>
                  setPickedApp(
                    choices.find((choice) => choice.identifier === identifier),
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
                disabled={pending}
                id={keywordId}
                onChange={(event) => {
                  setPickedApp(app);
                  setWords(event.target.value);
                }}
                spellCheck={false}
                value={words}
              />
            </div>
          </div>
          <div>
            <Button
              disabled={pending || keyword === ""}
              disabledReason={t(
                pending
                  ? "savingCapturePreference"
                  : "scopedExclusionKeywordRequired",
              )}
              type="submit"
              variant="outline"
            >
              {t("scopedExclusionAdd")}
            </Button>
          </div>
        </Form>
      )}
      {app === undefined || keyword === "" ? null : (
        <ScopedExclusionPreview
          app={app}
          date={date}
          key={JSON.stringify([date, app.identifier, keyword])}
          keyword={keyword}
        />
      )}
    </ListGroup>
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
    <p className="text-muted-foreground text-xs" role="status">
      {message}
    </p>
  );
};
