import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";

import { useFormatter } from "@/i18n/formatting-context";

type Occurrence = {
  ordinal: number;
  rawText: string;
  page: number | null;
  resolution: "resolved" | "unresolved" | "ambiguous";
  readerPath: string | null;
};

export const DocumentCitations = ({
  citations,
  hasMore,
}: {
  citations: readonly Occurrence[];
  hasMore: boolean;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  if (citations.length === 0) {
    return null;
  }
  return (
    <div className="border-y px-4 py-2 text-sm">
      <Collapsible>
        <CollapsibleTrigger>
          {t("common.citations")} ({format.number(citations.length)}
          {hasMore ? "+" : ""})
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <ol className="divide-y">
            {citations.map(
              ({ ordinal, rawText, page, resolution, readerPath }) => (
                <li
                  key={ordinal}
                  className="flex flex-wrap items-baseline justify-between gap-2 py-2"
                >
                  {resolution === "resolved" &&
                  readerPath?.startsWith("/law/") ? (
                    <a
                      className="wrap-break-word underline underline-offset-2"
                      href={sanitizeHref(readerPath)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <bdi>{rawText}</bdi>
                    </a>
                  ) : (
                    <>
                      <bdi className="wrap-break-word">{rawText}</bdi>
                      <span className="text-muted-foreground text-xs">
                        {resolution === "ambiguous"
                          ? t("avt.runs.carryOver.outcomes.ambiguous")
                          : t("internalLibrary.unresolvedReference")}
                      </span>
                    </>
                  )}
                  {page !== null && (
                    <span className="text-muted-foreground text-xs">
                      {t("common.page", { page: format.number(page) })}
                    </span>
                  )}
                </li>
              ),
            )}
          </ol>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};
