import { ReviewDiffText } from "@stll/ui/review-diff-text";

import { compareLines } from "@/components/skill-changes/compare-file.logic";

type TextDiffProps = { baseline: string; text: string };

/** A short text as it would become, marked against what it is. */
export const TextDiff = ({ baseline, text }: TextDiffProps) => (
  <div className="flex flex-col gap-0.5 text-sm">
    {compareLines(baseline, text).map(({ id, segments }) => (
      <p className="wrap-anywhere whitespace-pre-wrap" dir="auto" key={id}>
        <ReviewDiffText segments={segments} />
      </p>
    ))}
  </div>
);
