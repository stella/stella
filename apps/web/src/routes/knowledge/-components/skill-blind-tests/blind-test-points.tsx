import { useState } from "react";

import { useTranslations } from "use-intl";

import { SKILL_BLIND_TEST_LIMITS } from "@stll/api-contract/skill-blind-test";
import type { SkillBlindTestPoint } from "@stll/api-contract/skill-blind-test";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { PlusIcon, XIcon } from "@stll/ui/icons";
import { Prose } from "@stll/ui/prose";
import { Textarea } from "@stll/ui/textarea";

import { BlockingForm } from "@/components/blocking-form";
import { useFormatter } from "@/i18n/formatting-context";

import {
  KIND_KEY,
  pointsToConfirm,
  repeatsPoint,
  withAddedPoint,
} from "./skill-blind-tests.logic";

type BlindTestPointsProps = {
  onConfirm: (points: SkillBlindTestPoint[]) => Promise<unknown>;
  points: readonly SkillBlindTestPoint[];
};

/** The author settles what the answer is held to before seeing any answer. */
export const BlindTestPoints = ({
  onConfirm,
  points,
}: BlindTestPointsProps) => {
  const t = useTranslations();
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const format = useFormatter();
  const [draft, setDraft] = useState<readonly SkillBlindTestPoint[]>(points);
  const confirmed = pointsToConfirm(draft);
  const submit = async () => await onConfirm(confirmed);
  return (
    <BlockingForm dirty={draft !== points} onSubmit={submit} width="full">
      <div className="flex w-full flex-col gap-4">
        <div className="flex flex-col gap-1">
          <Heading level={3} variant="section">
            {tTests("pointsTitle")}
          </Heading>
          <Prose size="sm" tone="muted">
            {tTests("pointsHint")}
          </Prose>
        </div>
        <ol className="divide-y rounded-xl border">
          {draft.map(({ id, kind, quote, text }, index) => (
            <li className="flex items-start gap-3 px-4 py-3" key={id}>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-sm">
                <Textarea
                  aria-label={tTests("pointLabel", {
                    number: format.number(index + 1),
                  })}
                  maxLength={SKILL_BLIND_TEST_LIMITS.pointChars}
                  onChange={(event) => {
                    const { value } = event.currentTarget;
                    setDraft((current) =>
                      current.map((point) =>
                        point.id === id ? { ...point, text: value } : point,
                      ),
                    );
                  }}
                  placeholder={tTests("pointPlaceholder")}
                  inline
                  value={text}
                />
                {quote !== null && (
                  <p
                    className="text-muted-foreground text-xs text-pretty wrap-break-word"
                    dir="auto"
                  >
                    {repeatsPoint(text, quote)
                      ? t(KIND_KEY[kind])
                      : tTests("pointSource", {
                          kind: t(KIND_KEY[kind]),
                          quote,
                        })}
                  </p>
                )}
              </div>
              <Button
                aria-label={t("common.remove")}
                onClick={() =>
                  setDraft((current) =>
                    current.filter((point) => point.id !== id),
                  )
                }
                size="icon-sm"
                variant="ghost"
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={confirmed.length === 0}
            disabledReason={tTests("pointsNeeded")}
            type="submit"
          >
            {tTests("runSkill")}
          </Button>
          {draft.length < SKILL_BLIND_TEST_LIMITS.points && (
            <Button
              onClick={() => setDraft((current) => withAddedPoint(current))}
              variant="ghost"
            >
              <PlusIcon />
              {tTests("addPoint")}
            </Button>
          )}
        </div>
      </div>
    </BlockingForm>
  );
};
