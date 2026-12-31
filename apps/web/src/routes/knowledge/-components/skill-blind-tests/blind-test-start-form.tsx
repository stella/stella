import { useId, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SKILL_BLIND_TEST_LIMITS,
  SKILL_BLIND_TEST_RETENTION_DAYS,
} from "@stll/api-contract/skill-blind-test";
import type { SkillBlindTestDocumentProblem } from "@stll/api-contract/skill-blind-test";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Prose } from "@stll/ui/prose";
import { Step, Steps } from "@stll/ui/steps";
import { Tooltip, TooltipContent, TooltipTrigger } from "@stll/ui/tooltip";

import { BlockingForm } from "@/components/blocking-form";
import { RunSizeConfirmDialog } from "@/components/usage/run-size-confirm-dialog";
import { runSizeConfirmationDetail } from "@/components/usage/run-size-confirmation";
import type { RunSizeConfirmationDetail } from "@/components/usage/run-size-confirmation";
import { MatterCombobox } from "@/components/workspaces/matter-combobox";
import type { MatterOption } from "@/components/workspaces/matter-combobox";
import { MatterDocumentPicker } from "@/components/workspaces/matter-document-picker";
import {
  useFormattingLocale,
  useStepsMarkerStyle,
} from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
import { workspaceFilesOptions } from "@/lib/workspaces/queries/entities";

import { BlindTestPlaceNote } from "./blind-test-place-note";
import {
  documentsBesideOutcome,
  PROBLEM_KEY,
  REFUSAL_KEY,
  TOO_LONG_KEY,
} from "./skill-blind-tests.logic";

type DocumentProblem = {
  entityId: string;
  name: string;
  problem: SkillBlindTestDocumentProblem;
};

/** Why the last start was turned down, next to what has to change. */
type StartProblem =
  | { type: "message"; message: string }
  | { type: "documents"; problems: DocumentProblem[] };

type BlindTestStartFormProps = {
  /** Null where there is no list to go back to. */
  onCancel: (() => void) | null;
  /** The author began to fill the form in. */
  onBegun: () => void;
  onStarted: (testId: string) => void;
  organizationId: string;
  skillId: string;
  userId: string;
};

/** Which matter to try the skill on, what it gets and what it is held to. */
export const BlindTestStartForm = ({
  onBegun,
  onCancel,
  onStarted,
  organizationId,
  skillId,
  userId,
}: BlindTestStartFormProps) => {
  const t = useTranslations();
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const formattingLocale = useFormattingLocale();
  const markerStyle = useStepsMarkerStyle();
  const matterFieldId = useId();
  const outcomeHintId = useId();
  const documentsHintId = useId();
  const queryClient = useQueryClient();
  const [matter, setMatter] = useState<MatterOption | null>(null);
  const [outcomeId, setOutcomeId] = useState<string | null>(null);
  const [documentIds, setDocumentIds] = useState<string[]>([]);
  const [problem, setProblem] = useState<StartProblem | null>(null);
  const [confirmation, setConfirmation] =
    useState<RunSizeConfirmationDetail | null>(null);

  /** The files the pickers loaded; undefined before they did. */
  const filesOfMatter = (workspaceId: string) =>
    queryClient.getQueryData(workspaceFilesOptions(workspaceId).queryKey);

  const start = async (confirmedUnits?: number) => {
    if (matter === null || outcomeId === null) {
      return;
    }
    setProblem(null);
    setConfirmation(null);
    const sent = await Result.tryPromise(
      async () =>
        await invokeAppOnlyWrite("skill-blind-tests.create", async () => {
          const { data, error } = await api["skill-blind-tests"].post({
            skillId: toSafeId<"agentSkill">(skillId),
            workspaceId: toSafeId<"workspace">(matter.id),
            outcomeEntityId: toSafeId<"entity">(outcomeId),
            documentEntityIds: documentIds.map((id) => toSafeId<"entity">(id)),
            ...(confirmedUnits === undefined ? {} : { confirmedUnits }),
          });
          return error
            ? { type: "failed" as const, error }
            : { type: "answered" as const, data };
        }),
    );
    if (Result.isError(sent)) {
      notifyUserError(sent.error, tTests("startFailed"));
      return;
    }
    if (sent.value.type === "failed") {
      const { error } = sent.value;
      const detail = runSizeConfirmationDetail(error);
      if (detail === null) {
        notifyUserError(toAPIError(error), tTests("startFailed"));
      } else {
        setConfirmation(detail);
      }
      return;
    }
    const { data } = sent.value;
    switch (data.type) {
      case "started":
        // The test opens first: a list with it in it would take the form away.
        onStarted(data.id);
        await queryClient.invalidateQueries({
          queryKey: knowledgeKeys.skills.blindTestsOf(
            organizationId,
            userId,
            skillId,
          ),
        });
        return;
      case "refused":
        setProblem({ type: "message", message: t(REFUSAL_KEY[data.reason]) });
        return;
      case "too_long":
        setProblem({
          type: "message",
          message: t(TOO_LONG_KEY[data.what]),
        });
        return;
      case "documents": {
        const names = new Map(
          filesOfMatter(matter.id)?.map(({ entityId, fileName, name }) => [
            entityId,
            name ?? fileName,
          ]),
        );
        setProblem({
          type: "documents",
          problems: data.problems.map(({ entityId, problem: reason }) => ({
            entityId,
            name: names.get(entityId) ?? t("common.document"),
            problem: reason,
          })),
        });
        return;
      }
      default:
        data satisfies never;
        panic("Unhandled blind test start");
    }
  };

  const submit = async () => await start();
  const ready = matter !== null && outcomeId !== null && documentIds.length > 0;
  return (
    <BlockingForm dirty={matter !== null} onSubmit={submit} width="full">
      <div className="flex w-full max-w-xl flex-col gap-5">
        <Prose size="sm">{tTests("intro")}</Prose>
        <Steps lang={formattingLocale} markerStyle={markerStyle}>
          <Step>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={matterFieldId}>{t("common.matter")}</Label>
              <MatterCombobox
                activeOrganizationId={organizationId}
                id={matterFieldId}
                matters="active-and-archived"
                onChange={(next) => {
                  onBegun();
                  setMatter(next);
                  setOutcomeId(null);
                  setDocumentIds([]);
                  setProblem(null);
                }}
                userId={userId}
                value={matter}
              />
            </div>
          </Step>
          <Step>
            <div className="flex flex-col gap-1.5">
              {matter === null ? (
                <WaitingField
                  hintId={outcomeHintId}
                  label={tTests("outcome")}
                />
              ) : (
                <MatterDocumentPicker
                  key={`outcome:${matter.id}`}
                  label={tTests("outcome")}
                  maxPicked={1}
                  onChange={(ids) => {
                    const picked = ids.at(0) ?? null;
                    setOutcomeId(picked);
                    setDocumentIds((current) =>
                      documentsBesideOutcome({
                        documentIds: current,
                        files:
                          filesOfMatter(matter.id) ??
                          panic(
                            "An outcome was chosen before the files loaded",
                          ),
                        outcomeId: picked,
                      }),
                    );
                  }}
                  pickedEntityIds={outcomeId === null ? [] : [outcomeId]}
                  workspaceId={matter.id}
                />
              )}
              <p className="text-muted-foreground text-xs" id={outcomeHintId}>
                {tTests("outcomeHint")}
              </p>
            </div>
          </Step>
          <Step>
            <div className="flex flex-col gap-1.5">
              {matter === null ? (
                <WaitingField
                  hintId={documentsHintId}
                  label={tTests("documents")}
                />
              ) : (
                <MatterDocumentPicker
                  excludedEntityId={outcomeId}
                  key={`documents:${matter.id}`}
                  label={tTests("documents")}
                  later={{
                    thanEntityId: outcomeId,
                    note: tTests("laterDocuments"),
                  }}
                  maxPicked={SKILL_BLIND_TEST_LIMITS.documents}
                  onChange={setDocumentIds}
                  pickedEntityIds={documentIds}
                  workspaceId={matter.id}
                />
              )}
              <p className="text-muted-foreground text-xs" id={documentsHintId}>
                {tTests("documentsHint", {
                  count: SKILL_BLIND_TEST_LIMITS.documents,
                })}
              </p>
            </div>
          </Step>
        </Steps>
        {problem !== null && <StartProblemNote problem={problem} />}
        <Prose size="sm" tone="muted">
          {tTests("startNote", { days: SKILL_BLIND_TEST_RETENTION_DAYS })}
        </Prose>
        <BlindTestPlaceNote organizationId={organizationId} userId={userId} />
        <div className="flex gap-2">
          <Button
            variant="outline"
            disabled={!ready}
            disabledReason={tTests("startNeeds")}
            type="submit"
          >
            {tTests("start")}
          </Button>
          {onCancel !== null && (
            <Button onClick={onCancel} variant="ghost">
              {t("common.cancel")}
            </Button>
          )}
        </div>
      </div>
      <RunSizeConfirmDialog
        confirmLabel={tTests("start")}
        detail={confirmation}
        onConfirm={() =>
          detached(
            start(confirmation?.estimatedUnits),
            "skill-blind-tests.confirm-start",
          )
        }
        onDismiss={() => setConfirmation(null)}
        title={tTests("startConfirm")}
      />
    </BlockingForm>
  );
};

type WaitingFieldProps = {
  /** The line below the field that explains the step. */
  hintId: string;
  label: string;
};

/**
 * A step that waits for the matter: its name, and a field nobody can use yet.
 * Like a Button with a `disabledReason` it can still be reached, and says what
 * it waits for.
 */
const WaitingField = ({ hintId, label }: WaitingFieldProps) => {
  const t = useTranslations();
  const id = useId();
  const reasonId = useId();
  const reason = t("common.selectAMatter");
  return (
    <div className="flex flex-col gap-1.5 opacity-64">
      <Label htmlFor={id}>{label}</Label>
      <Tooltip>
        <TooltipTrigger
          render={
            <Input
              aria-describedby={`${reasonId} ${hintId}`}
              aria-disabled
              id={id}
              placeholder={t("common.search")}
              readOnly
            />
          }
        />
        <TooltipContent>{reason}</TooltipContent>
      </Tooltip>
      <span className="sr-only" id={reasonId}>
        {reason}
      </span>
    </div>
  );
};

const StartProblemNote = ({ problem }: { problem: StartProblem }) => {
  const t = useTranslations();
  switch (problem.type) {
    case "message":
      return (
        <p className="text-destructive text-sm" role="alert">
          {problem.message}
        </p>
      );
    case "documents":
      return (
        <ul className="flex flex-col gap-1 text-sm" role="alert">
          {problem.problems.map(({ entityId, name, problem: reason }) => (
            <li className="flex flex-col" key={entityId}>
              <BidiText as="span" className="font-medium">
                {name}
              </BidiText>
              <span className="text-destructive">{t(PROBLEM_KEY[reason])}</span>
            </li>
          ))}
        </ul>
      );
    default:
      problem satisfies never;
      return panic("Unhandled blind test start problem");
  }
};
