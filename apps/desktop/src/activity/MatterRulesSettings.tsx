import { useId, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useFormatter, useTranslations } from "use-intl";
import * as v from "valibot";

import { normalizeBrowserHost } from "@stll/api-contract/desktop-billing-drafts";
import type { DesktopMatterResolution } from "@stll/api-contract/desktop-time-entries";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ListEmpty } from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";

import { calendarDate, MINUTE_MS } from "./activity-logic";
import type { MatterRule } from "./matter-learning";
import { resolveMatters } from "./matter-resolve";
import { useRuleLabel } from "./matter-rule-label";
import {
  matterRulePreviewDaySchema,
  previewMatterRule,
} from "./matter-rule-preview.logic";
import { useMatterRules } from "./matter-rules-store";
import { useMinutesLabel } from "./use-duration-label";

type MatterNames =
  | { type: "loading" }
  | { type: "failed"; request: string }
  | {
      type: "ready";
      request: string;
      resolved: readonly DesktopMatterResolution[];
    };

/** The rules' matters, read under the member's current access: a matter the
 * member lost is "unavailable", never named from the rule. */
const useRuleMatterNames = (rules: readonly MatterRule[]) => {
  const [names, setNames] = useState<MatterNames>({ type: "loading" });
  const [attempt, setAttempt] = useState(0);
  const ids = [...new Set(rules.map(({ matterId }) => matterId))]
    .sort()
    .join(" ");
  // A retry asks again for the same ids.
  const request = `${String(attempt)}:${ids}`;
  useExternalSyncEffect(() => {
    let current = true;
    const asked = request.slice(request.indexOf(":") + 1);
    if (asked !== "") {
      resolveMatters(
        asked.split(" "),
        async (chunk) =>
          await invoke<DesktopMatterResolution[]>(
            "time_entry_resolve_rule_matters",
            {
              ids: chunk,
            },
          ),
      )
        .then((resolved) => {
          if (current) {
            setNames({ type: "ready", request, resolved });
          }
          return undefined;
        })
        .catch(() => {
          if (current) {
            setNames({ type: "failed", request });
          }
        });
    }
    return () => {
      current = false;
    };
  }, [request]);
  let currentNames: MatterNames = { type: "loading" };
  if (ids === "") {
    currentNames = { type: "ready", request, resolved: [] };
  } else if (names.type !== "loading" && names.request === request) {
    currentNames = names;
  }
  return {
    names: currentNames,
    retry: () => setAttempt((count) => count + 1),
  } satisfies { names: MatterNames; retry: () => void };
};

const RuleRow = ({
  rule,
  rules,
  date,
  names,
  matter,
  review,
  onSave,
  onDelete,
}: {
  rule: MatterRule;
  rules: readonly MatterRule[];
  date: string;
  names: MatterNames;
  matter: string | null;
  /** The rule names a credential or account number, which recorded details
   * no longer show: it is never changed for the member, only flagged. */
  review: boolean;
  onSave: (value: string) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
}) => {
  const t = useTranslations("activity");
  const tClipboard = useTranslations("clipboard");
  const ruleLabel = useRuleLabel();
  const [value, setValue] = useState(rule.value);
  const errorId = useId();
  const candidate =
    rule.field === "browserHost" ? normalizeBrowserHost(value) : value.trim();
  const invalidSite = rule.field === "browserHost" && candidate === null;
  const changed =
    candidate !== null && candidate.length > 0 && candidate !== rule.value;
  return (
    <SettingsPanel>
      <div className="flex flex-col gap-2">
        <p className="text-sm text-pretty">
          <bdi>{ruleLabel(rule)}</bdi>
        </p>
        {matter === null ? null : (
          <p className="text-muted-foreground text-xs">
            {t("matterRuleFiles", { matter })}
          </p>
        )}
        {review ? (
          <p className="text-destructive text-xs text-pretty">
            {t("matterRuleReview")}
          </p>
        ) : null}
        <Form
          density="compact"
          layout="inline"
          onSubmit={(event) => {
            event.preventDefault();
            if (changed) {
              void onSave(candidate);
            }
          }}
        >
          <Input
            aria-describedby={invalidSite ? errorId : undefined}
            aria-invalid={invalidSite}
            aria-label={t("matterRuleValue")}
            className="min-w-0 grow basis-48"
            onChange={(event) => setValue(event.target.value)}
            value={value}
          />
          {/* The actions wrap together, below the value when it needs the row. */}
          <div className="flex gap-2">
            <Button type="submit" variant="outline">
              {tClipboard("save")}
            </Button>
            <DestructiveConfirm
              cancelLabel={t("cancel")}
              confirmLabel={t("matterRuleDelete")}
              description={t("matterRuleDeleteConsequence", {
                rule: ruleLabel(rule),
              })}
              describeFailure={() => t("matterLearningSaveFailed")}
              onConfirm={async () =>
                (await onDelete())
                  ? "done"
                  : { type: "failed", message: t("matterLearningSaveFailed") }
              }
              title={t("matterRuleDeleteTitle")}
              trigger={
                <Button type="button" variant="ghost">
                  <Trash2Icon aria-hidden="true" />
                  {t("matterRuleDelete")}
                </Button>
              }
            />
          </div>
        </Form>
        {invalidSite ? (
          <p className="text-destructive text-xs" id={errorId}>
            {t("matterRuleInvalidSite")}
          </p>
        ) : null}
        {changed ? (
          <RulePreview
            key={date}
            date={date}
            draft={{ ...rule, value: candidate }}
            names={names}
            rules={rules}
          />
        ) : null}
      </div>
    </SettingsPanel>
  );
};

/** A read that failed, with the way to read again, on the rules' surface. */
const RulesFailure = ({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) => {
  const t = useTranslations("activity");
  return (
    <SettingsPanel>
      <div
        role="alert"
        className="text-destructive flex items-center gap-2 text-sm"
      >
        {message}
        <Button onClick={onRetry} variant="ghost">
          {t("retry")}
        </Button>
      </div>
    </SettingsPanel>
  );
};

/** The member's own matter rules: what each files, under which matter;
 * editable and deletable, kept only on this computer. */
export const MatterRulesSettings = ({ date }: { date: string }) => {
  const t = useTranslations("activity");
  const { state, saveFailed, update, retry } = useMatterRules();
  const rules = state.type === "ready" ? state.value.rules : [];
  const reviewRuleIds = new Set(
    state.type === "ready" ? state.value.reviewRuleIds : [],
  );
  const { names, retry: retryNames } = useRuleMatterNames(rules);
  const matterLabel = (matterId: string) => {
    if (names.type !== "ready") {
      return null;
    }
    for (const resolution of names.resolved) {
      if (
        resolution.type === "accessible" &&
        resolution.matter.id === matterId
      ) {
        return resolution.matter.name;
      }
    }
    return t("matterUnavailable");
  };
  return (
    <SettingsSection
      description={t("matterRulesDescription")}
      title={t("matterRulesTitle")}
    >
      {state.type === "loading" ? <ListItemSkeleton index={0} /> : null}
      {state.type === "unavailable" ? (
        <ListEmpty>{t("matterRulesUnavailable")}</ListEmpty>
      ) : null}
      {state.type === "failed" ? (
        <RulesFailure message={t("matterLearningFailed")} onRetry={retry} />
      ) : null}
      {names.type === "failed" ? (
        <RulesFailure message={t("matterNamesFailed")} onRetry={retryNames} />
      ) : null}
      {saveFailed ? (
        <SettingsPanel>
          <p role="alert" className="text-destructive text-sm">
            {t("matterLearningSaveFailed")}
          </p>
        </SettingsPanel>
      ) : null}
      {state.type === "ready" && rules.length === 0 ? (
        <ListEmpty>{t("matterRulesEmpty")}</ListEmpty>
      ) : null}
      {rules.map((rule) => (
        <RuleRow
          key={`${rule.id}:${rule.value}`}
          date={date}
          names={names}
          rules={rules}
          matter={matterLabel(rule.matterId)}
          onDelete={async () =>
            await update(
              (current) => ({
                ...current,
                rules: current.rules.filter(({ id }) => id !== rule.id),
              }),
              "dialog",
            )
          }
          onSave={async (value) =>
            await update((current) => ({
              ...current,
              rules: current.rules.map((saved) =>
                saved.id === rule.id
                  ? {
                      id: saved.id,
                      field: saved.field,
                      op: saved.op,
                      value,
                      matterId: saved.matterId,
                    }
                  : saved,
              ),
            }))
          }
          review={reviewRuleIds.has(rule.id)}
          rule={rule}
        />
      ))}
    </SettingsSection>
  );
};

type PreviewDay =
  | { type: "loading" }
  | { type: "failed" }
  | { type: "ready"; day: v.InferOutput<typeof matterRulePreviewDaySchema> };

const RulePreview = ({
  date,
  draft,
  names,
  rules,
}: {
  date: string;
  draft: MatterRule;
  names: MatterNames;
  rules: readonly MatterRule[];
}) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const minutes = useMinutesLabel();
  const [view, setView] = useState<PreviewDay>({ type: "loading" });
  useExternalSyncEffect(() => {
    let current = true;
    invoke<unknown>("activity_get_matter_rule_preview_day", { date })
      .then((response) => {
        if (current) {
          const day = v.safeParse(matterRulePreviewDaySchema, response);
          setView(
            day.success
              ? { type: "ready", day: day.output }
              : { type: "failed" },
          );
        }
        return undefined;
      })
      .catch(() => {
        if (current) {
          setView({ type: "failed" });
        }
      });
    return () => {
      current = false;
    };
  }, [date]);

  let content = <p>{t("matterRulePreviewLoading")}</p>;
  if (view.type === "failed" || names.type === "failed") {
    content = <p>{t("errorRead")}</p>;
  } else if (view.type === "ready" && names.type === "ready") {
    const preview = previewMatterRule({
      day: view.day,
      rules,
      draft,
      openMatterIds: new Set(
        names.resolved.flatMap((resolution) =>
          resolution.type === "accessible" ? [resolution.matter.id] : [],
        ),
      ),
    });
    const labels = [
      { label: t("matterRulePreviewNew"), duration: preview.newlyAssignedMs },
      { label: t("matterRulePreviewMoved"), duration: preview.reassignedMs },
      { label: t("matterRulePreviewRemoved"), duration: preview.removedMs },
      { label: t("matterRulePreviewConflict"), duration: preview.conflictMs },
    ].filter(({ duration }) => duration > 0);
    content = (
      <>
        {labels.length === 0 ? <p>{t("matterRulePreviewEmpty")}</p> : null}
        {labels.length > 0 || preview.protectedMs > 0 ? (
          <DetailsGrid variant="list" labelWidth="lg">
            {labels.map(({ label, duration }) => (
              <DetailsItem key={label} label={label}>
                <span className="tabular-nums">
                  {minutes(Math.floor(duration / MINUTE_MS))}
                </span>
              </DetailsItem>
            ))}
            {preview.protectedMs > 0 ? (
              <DetailsItem label={t("matterRulePreviewProtected")}>
                <span className="tabular-nums">
                  {minutes(Math.floor(preview.protectedMs / MINUTE_MS))}
                </span>
              </DetailsItem>
            ) : null}
          </DetailsGrid>
        ) : null}
        {preview.examples.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {preview.examples.map(([label, duration]) => (
              <li className="flex justify-between gap-3" key={label}>
                <bdi className="min-w-0 wrap-anywhere">{label}</bdi>
                <span className="shrink-0 tabular-nums">
                  {minutes(Math.floor(duration / MINUTE_MS))}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </>
    );
  }
  return (
    <div
      className="text-muted-foreground flex flex-col gap-2 text-xs"
      aria-live="polite"
    >
      <h4 className="text-foreground font-medium">
        {t("matterRulePreviewTitle", {
          date: format.dateTime(calendarDate(date), { dateStyle: "long" }),
        })}
      </h4>
      {content}
    </div>
  );
};
