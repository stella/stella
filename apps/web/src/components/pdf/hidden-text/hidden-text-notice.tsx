import { useId } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { VIEWER_OVERLAY_BAR_END_CLEARANCE } from "@/components/inspector/viewer-overlay-bar";
import { HiddenTextFindingsList } from "@/components/pdf/hidden-text/hidden-text-findings";
import { useFormatter } from "@/i18n/formatting-context";
import type {
  HiddenTextFinding,
  HiddenTextFindings,
} from "@/lib/workspaces/queries/hidden-text";

type HiddenTextNoticeProps = {
  findings: HiddenTextFindings;
  onOpenChange: (open: boolean) => void;
  onShowOnPage: (finding: HiddenTextFinding) => void;
  open: boolean;
  /** The viewer's controls float over the top inline-end corner. */
  underOverlayBar: boolean;
};

/**
 * The line above a PDF whose pages hide text: what is there, what follows from
 * it, and the text itself on request.
 */
export const HiddenTextNotice = ({
  findings,
  onOpenChange,
  onShowOnPage,
  open,
  underOverlayBar,
}: HiddenTextNoticeProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const listId = useId();
  const [firstPage, ...otherPages] = findings.hidingPages;
  if (firstPage === undefined) {
    return null;
  }

  return (
    <div className="bg-background shrink-0 border-b px-3 py-1.5">
      <div
        className={cn(
          "flex flex-wrap items-start gap-x-3 gap-y-1",
          underOverlayBar && VIEWER_OVERLAY_BAR_END_CLEARANCE,
        )}
      >
        <p className="text-foreground min-w-60 flex-1 text-sm" role="status">
          {otherPages.length === 0
            ? t("workspaces.pdf.hiddenText.onPage", {
                page: format.number(firstPage),
              })
            : t("workspaces.pdf.hiddenText.onPages", {
                count: findings.hidingPages.length,
              })}
        </p>
        <Button
          aria-controls={open ? listId : undefined}
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
          size="xs"
          variant="outline"
        >
          {open
            ? t("workspaces.pdf.hiddenText.hide")
            : t("fileDetail.showText")}
        </Button>
      </div>
      {open ? (
        <ScrollArea axis="vertical" className="max-h-48" id={listId}>
          <div className="pt-2 pb-1">
            <HiddenTextFindingsList
              findings={findings}
              onShowOnPage={onShowOnPage}
            />
          </div>
        </ScrollArea>
      ) : null}
    </div>
  );
};
