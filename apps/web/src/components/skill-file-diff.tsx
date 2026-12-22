import { type ReactNode, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ReviewDiffText } from "@stll/ui/review-diff-text";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";

import {
  type ComparedLine,
  type ComparedRun,
  compareLines,
  foldUnchangedLines,
} from "./skill-file-diff.logic";

type SkillTextDiffProps = { baseline: string; text: string };

/** A text as it would become, marked against what it is, every line whole. */
export const SkillTextDiff = ({ baseline, text }: SkillTextDiffProps) => (
  <div className="flex flex-col gap-0.5 text-sm">
    {foldUnchangedLines(compareLines(baseline, text)).map((run) =>
      run.type === "folded" ? (
        <FoldedLines key={run.lines.at(0)?.id} run={run} />
      ) : (
        <ComparedLines key={run.lines.at(0)?.id} lines={run.lines} />
      ),
    )}
  </div>
);

const FoldedLines = ({ run }: { run: ComparedRun }) => {
  const t = useTranslations();
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  return open ? (
    <ComparedLines lines={run.lines} />
  ) : (
    <div>
      <Button onClick={() => setOpen(true)} size="xs" variant="ghost">
        {t("common.showMoreCount", { count: format.number(run.lines.length) })}
      </Button>
    </div>
  );
};

const ComparedLines = ({ lines }: { lines: readonly ComparedLine[] }) =>
  lines.map(({ changed, id, segments }) => (
    <p
      className={cn(
        "min-h-5 border-s-2 ps-3 wrap-anywhere whitespace-pre-wrap",
        changed ? "border-foreground/30" : "border-transparent",
      )}
      dir="auto"
      key={id}
    >
      <ReviewDiffText segments={segments} />
    </p>
  ));

type SkillFileDiffProps = SkillTextDiffProps & {
  heading?: ReactNode;
  label: string;
};

/** One skill file as it would become, marked against what it is. */
export const SkillFileDiff = ({
  baseline,
  heading,
  label,
  text,
}: SkillFileDiffProps) => (
  <section aria-label={label} className="flex flex-col gap-2">
    {heading}
    <SkillTextDiff baseline={baseline} text={text} />
  </section>
);
