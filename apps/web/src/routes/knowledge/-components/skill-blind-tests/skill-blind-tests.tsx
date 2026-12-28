import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { SKILL_BLIND_TEST_LIMITS } from "@stll/api-contract/skill-blind-test";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import { Prose } from "@stll/ui/prose";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { Timestamp } from "@/components/timestamp";
import { useFormatter } from "@/i18n/formatting-context";
import { skillBlindTestsOptions } from "@/lib/knowledge/skill-blind-test-queries";
import type { SkillBlindTestSummary } from "@/lib/knowledge/skill-blind-test-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { BlindTestDetail } from "./blind-test-detail";
import { BlindTestStartForm } from "./blind-test-start-form";
import { CONTAMINATION_KEY, STATUS_VIEW } from "./skill-blind-tests.logic";

type SkillBlindTestsProps = {
  organizationId: string;
  skillId: string;
  userId: string;
};

type Shown = { type: "list" } | { type: "new" } | { type: "test"; id: string };

/**
 * The reader's own blind tests of one skill. The same view stands on the
 * saved skill's page and beside a build's files, once the build has a skill.
 */
export const SkillBlindTests = ({
  organizationId,
  skillId,
  userId,
}: SkillBlindTestsProps) => {
  const [shown, setShown] = useState<Shown>({ type: "list" });
  const view = queryView(
    useQuery(skillBlindTestsOptions(organizationId, userId, skillId)),
    {
      isEmpty: ({ tests }) => tests.length === 0,
    },
  );
  useQueryViewError(view, "SkillBlindTests:list");
  const showList = () => setShown({ type: "list" });
  const showTest = (id: string) => setShown({ type: "test", id });
  if (shown.type === "test") {
    return (
      <BlindTestDetail
        key={shown.id}
        onBack={showList}
        organizationId={organizationId}
        testId={shown.id}
        userId={userId}
      />
    );
  }
  const hasTests = view.type === "items" && view.items.tests.length > 0;
  // Without a test the form is the page. Begun, it stays whatever the list
  // turns out to hold.
  if (shown.type === "new" || view.type === "empty") {
    return (
      <BlindTestStartForm
        onBegun={() => setShown({ type: "new" })}
        onCancel={hasTests ? showList : null}
        onStarted={showTest}
        organizationId={organizationId}
        skillId={skillId}
        userId={userId}
      />
    );
  }
  return (
    <div className="flex w-full flex-col gap-4">
      {hasTests && (
        <TestList
          onNew={() => setShown({ type: "new" })}
          onOpen={showTest}
          {...view.items}
        />
      )}
      <QueryViewFeedback view={view} />
    </div>
  );
};

type TestListProps = {
  onNew: () => void;
  onOpen: (testId: string) => void;
  tests: readonly SkillBlindTestSummary[];
  /** Whether older tests were left out. */
  truncated: boolean;
};

const TestList = ({ onNew, onOpen, tests, truncated }: TestListProps) => {
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <Heading level={3} variant="section">
          {tTests("title")}
        </Heading>
        <Button onClick={onNew} size="sm">
          {tTests("newTest")}
        </Button>
      </div>
      <List className="w-full">
        {tests.map((test) => (
          <TestRow key={test.id} onOpen={onOpen} test={test} />
        ))}
      </List>
      {truncated && (
        <Prose size="sm" tone="muted">
          {tTests("onlyNewest", { count: SKILL_BLIND_TEST_LIMITS.listed })}
        </Prose>
      )}
    </section>
  );
};

export const TestRow = ({
  onOpen,
  test,
}: {
  onOpen: (testId: string) => void;
  test: SkillBlindTestSummary;
}) => {
  const t = useTranslations();
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const format = useFormatter();
  const { labelKey, tone } = STATUS_VIEW[test.status];
  return (
    <ListItem
      render={<Button onClick={() => onOpen(test.id)} variant="plain" />}
    >
      <ListItemContent>
        <ListItemTitle>
          {test.workspaceName ?? t("common.matter")}
        </ListItemTitle>
        <ListItemDescription>
          <Timestamp
            renderLabel={(date) =>
              tTests("rowDetail", { date, count: test.documentCount })
            }
            value={test.createdAt}
          />
        </ListItemDescription>
        {test.score !== null && test.score.total > 0 && (
          <ListItemDescription>
            {tTests("scoreWithSkill", {
              found: format.number(test.score.withSkill),
              total: format.number(test.score.total),
            })}
          </ListItemDescription>
        )}
        {test.contaminations.map((sign) => (
          <ListItemDescription key={sign} lines={3}>
            {t(CONTAMINATION_KEY[sign])}
          </ListItemDescription>
        ))}
      </ListItemContent>
      <ListItemActions>
        <ListItemStatus tone={tone}>{t(labelKey)}</ListItemStatus>
      </ListItemActions>
    </ListItem>
  );
};
