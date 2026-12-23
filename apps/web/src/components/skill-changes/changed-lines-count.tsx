import { useTranslations } from "use-intl";

import { useFormatter } from "@/i18n/formatting-context";

type ChangedLinesCountProps = { additions: number; deletions: number };

/** Added and removed lines, as signed numbers. */
export const ChangedLinesCount = ({
  additions,
  deletions,
}: ChangedLinesCountProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <span className="shrink-0 text-xs whitespace-nowrap tabular-nums" dir="ltr">
      <span className="sr-only">
        {t("knowledge.agentSkills.review.changedLines", {
          added: format.number(additions),
          removed: format.number(deletions),
        })}
      </span>
      <span aria-hidden="true" className="text-success">
        +{format.number(additions)}
      </span>{" "}
      <span aria-hidden="true" className="text-destructive">
        −{format.number(deletions)}
      </span>
    </span>
  );
};
