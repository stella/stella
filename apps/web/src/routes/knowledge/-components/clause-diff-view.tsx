import { useTranslations } from "use-intl";

import { cn } from "@stll/ui/utils";

import type { ParagraphDiff } from "./clause-diff";

type ClauseDiffViewProps = {
  diffs: ParagraphDiff[];
};

export const ClauseDiffView = ({ diffs }: ClauseDiffViewProps) => {
  const t = useTranslations();
  const labels = {
    modified: t("common.edited"),
    added: t("folio.inserted"),
    removed: t("folio.deleted"),
  };
  return (
    <div className="space-y-1">
      {diffs.map((para, i) => (
        <p
          className="text-sm leading-relaxed"
          // oxlint-disable-next-line react/no-array-index-key -- diffs is a read-only paragraph diff recomputed fresh on every render (whole-list replace); paragraphs are non-interactive with no per-item state.
          key={i}
        >
          {para.status !== "equal" && (
            <span className="text-muted-foreground me-1 text-xs font-medium">
              {labels[para.status]}{" "}
            </span>
          )}
          {para.segments.map((seg, j) => (
            <span
              className={cn(
                seg.type === "added" && "bg-success/15 dark:bg-success/15",
                seg.type === "removed" &&
                  "bg-destructive/15 dark:bg-destructive/15 line-through",
              )}
              // oxlint-disable-next-line react/no-array-index-key -- segments is a read-only word-diff recomputed fresh on every render (whole-list replace); spans are non-interactive with no per-item state.
              key={j}
            >
              {seg.text}
            </span>
          ))}
        </p>
      ))}
    </div>
  );
};
