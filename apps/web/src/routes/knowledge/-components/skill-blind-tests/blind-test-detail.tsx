import { useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import type { SkillBlindTestPoint } from "@stll/api-contract/skill-blind-test";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ArrowLeftIcon } from "@stll/ui/icons";
import { ListItemStatus } from "@stll/ui/list";
import { Prose } from "@stll/ui/prose";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { describeUserError } from "@/lib/errors/user-toast";
import {
  type OpenSkillBlindTest,
  type SkillBlindTest,
  skillBlindTestOptions,
} from "@/lib/knowledge/skill-blind-test-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { BlindTestContaminations } from "./blind-test-contaminations";
import { BlindTestPoints } from "./blind-test-points";
import { BlindTestResults } from "./blind-test-results";
import { ERROR_KEY, REFUSAL_KEY, STATUS_VIEW } from "./skill-blind-tests.logic";
import { useBlindTestActions } from "./use-blind-test-actions";
import type { BlindTestActions } from "./use-blind-test-actions";

type BlindTestDetailProps = {
  onBack: () => void;
  organizationId: string;
  testId: string;
  userId: string;
};

/** One test, from the points its author settles to what the skill missed. */
export const BlindTestDetail = ({
  onBack,
  organizationId,
  testId,
  userId,
}: BlindTestDetailProps) => {
  const t = useTranslations();
  const view = queryView(
    useQuery(skillBlindTestOptions(organizationId, userId, testId)),
  );
  useQueryViewError(view, "BlindTestDetail:query");
  const actions = useBlindTestActions({ organizationId, testId, userId });
  return (
    <div className="flex w-full flex-col items-start gap-5">
      <Button className="-ms-3" onClick={onBack} size="sm" variant="ghost">
        <DirectionalIcon icon={ArrowLeftIcon} />
        {t("knowledge.agentSkills.blindTests.allTests")}
      </Button>
      <QueryViewFeedback view={view} />
      {view.type === "items" && (
        <LoadedTest actions={actions} onDeleted={onBack} test={view.items} />
      )}
    </div>
  );
};

type LoadedTestProps = {
  actions: BlindTestActions;
  onDeleted: () => void;
  test: SkillBlindTest;
};

const LoadedTest = ({ actions, onDeleted, test }: LoadedTestProps) => {
  const t = useTranslations();
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const format = useFormatter();
  const [isDeleting, setIsDeleting] = useState(false);
  const { access } = test;
  const matterName = test.workspaceName ?? t("common.matter");
  const { labelKey, tone } = STATUS_VIEW[test.status];
  const remove = async (): Promise<DestructiveConfirmOutcome> => {
    await actions.remove.mutateAsync();
    onDeleted();
    return "done";
  };
  return (
    <>
      <div className="flex w-full items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Heading level={2} variant="section">
            <BidiText>{matterName}</BidiText>
          </Heading>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <ListItemStatus tone={tone}>{t(labelKey)}</ListItemStatus>
            <span>
              {tTests("deletedOn", {
                date: format.dateTime(new Date(test.expiresAt), {
                  dateStyle: "long",
                }),
              })}
            </span>
          </div>
        </div>
        <Button onClick={() => setIsDeleting(true)} size="sm" variant="outline">
          {t("common.delete")}
        </Button>
      </div>
      {access.type === "refused" ? (
        <Prose size="sm">{t(REFUSAL_KEY[access.reason])}</Prose>
      ) : (
        <OpenTest access={access} actions={actions} test={test} />
      )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={matterName}
        confirmLabel={t("common.delete")}
        description={tTests("deleteDescription")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={tTests("deleteConfirmation")}
        loading={actions.remove.isPending}
        onConfirm={remove}
        onOpenChange={setIsDeleting}
        open={isDeleting}
        phrase="in-title"
        title={tTests("deleteTitle", { name: isolatedText(matterName) })}
      />
    </>
  );
};

type OpenTestProps = {
  access: OpenSkillBlindTest;
  actions: BlindTestActions;
  test: SkillBlindTest;
};

const OpenTest = ({ access, actions, test }: OpenTestProps) => (
  <>
    <Materials access={access} />
    {/* A finished test says it beside its score. */}
    {test.status !== "completed" && (
      <BlindTestContaminations contaminations={test.contaminations} />
    )}
    <TestState access={access} actions={actions} test={test} />
  </>
);

/** What the skill worked from and what it was held to. */
const Materials = ({ access }: { access: OpenSkillBlindTest }) => {
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  return (
    <div className="w-full">
      <DetailsGrid labelWidth="lg" orientation="auto" variant="list">
        <DetailsItem label={tTests("outcome")}>
          <BidiText>{access.outcome.name}</BidiText>
        </DetailsItem>
        <DetailsItem label={tTests("documents")}>
          <ul>
            {access.documents.map(({ entityId, name }) => (
              <li key={entityId}>
                <BidiText>{name}</BidiText>
              </li>
            ))}
          </ul>
        </DetailsItem>
      </DetailsGrid>
    </div>
  );
};

const TestState = ({ access, actions, test }: OpenTestProps) => {
  const t = useTranslations();
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const confirmPoints = async (points: SkillBlindTestPoint[]) =>
    await Result.tryPromise(
      async () => await actions.confirmPoints.mutateAsync(points),
    );
  const runAgain = (
    <Button
      disabled={actions.runAgain.isPending}
      disabledReason={t("common.loading")}
      onClick={() => actions.runAgain.mutate()}
      size="sm"
    >
      {tTests("runAgain")}
    </Button>
  );
  switch (test.status) {
    case "queued":
    case "running":
      return (
        <StateLine
          action={
            <Button
              disabled={actions.stop.isPending}
              disabledReason={t("common.loading")}
              onClick={() => actions.stop.mutate()}
              size="sm"
              variant="outline"
            >
              {tTests("stop")}
            </Button>
          }
        >
          {tTests(
            test.pointsConfirmedAt === null ? "listingPoints" : "answering",
          )}
        </StateLine>
      );
    case "awaiting_points":
      return access.points === null ? (
        panic("A blind test waits for points it does not have")
      ) : (
        <BlindTestPoints
          key={test.id}
          onConfirm={confirmPoints}
          points={access.points}
        />
      );
    case "completed":
      return access.results === null ? (
        panic("A finished blind test has no results")
      ) : (
        <BlindTestResults
          contaminations={test.contaminations}
          decide={actions.decide}
          decisions={test.decisions}
          results={access.results}
        />
      );
    case "failed":
      return (
        <StateLine
          action={test.errorCode === "skill_changed" ? null : runAgain}
        >
          {t(ERROR_KEY[test.errorCode ?? "internal"])}
        </StateLine>
      );
    case "stopped":
      return <StateLine action={runAgain}>{tTests("stoppedNote")}</StateLine>;
    default:
      test.status satisfies never;
      return panic("Unhandled blind test status");
  }
};

const StateLine = ({
  action,
  children,
}: {
  action: ReactNode;
  children: ReactNode;
}) => (
  <div className="flex w-full flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3">
    <p className="text-foreground min-w-0 flex-1 text-sm" role="status">
      {children}
    </p>
    {action}
  </div>
);
