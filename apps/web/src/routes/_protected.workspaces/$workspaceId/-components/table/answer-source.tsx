import { useContext } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import type { CitedPlace } from "@/lib/citations";
import {
  CitedPagesShown,
  TableCellOpen,
} from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement";

type AnswerSourceProps = {
  engaged: boolean;
  numeric: boolean;
  source: { onOpen: () => void; place: CitedPlace } | null;
};

/** The page of an answer: in every cell, or only in the one in use. */
export const AnswerSource = ({
  engaged,
  numeric,
  source,
}: AnswerSourceProps) => {
  const isOpen = useContext(TableCellOpen);
  const pagesShown = useContext(CitedPagesShown);
  if (source === null) {
    return numeric && pagesShown ? (
      <span aria-hidden="true" className="w-9 shrink-0" />
    ) : null;
  }
  return pagesShown || engaged || isOpen ? (
    <AnswerSourceButton
      isOpen={isOpen}
      numeric={numeric}
      onOpen={source.onOpen}
      placement={pagesShown && !isOpen ? "column" : "over"}
      source={source.place}
    />
  ) : null;
};

type AnswerSourceButtonProps = {
  isOpen: boolean;
  numeric: boolean;
  onOpen: () => void;
  /**
   * `column` keeps a place for it in every cell; `over` lays it on the cell
   * while the cell is in use, so nothing in the row moves for it.
   */
  placement: "column" | "over";
  source: CitedPlace;
};

/**
 * Where an answer was read, opening the document there. A Word file has no
 * fixed pages: its answer names the source without one, and opens at the
 * quoted passage.
 */
const AnswerSourceButton = ({
  isOpen,
  numeric,
  onOpen,
  placement,
  source,
}: AnswerSourceButtonProps) => {
  const t = useTranslations();
  const over = placement === "over";
  return (
    <Button
      aria-label={
        source.kind === "page"
          ? t("common.page", { page: String(source.pageNumber) })
          : t("common.viewSource")
      }
      className={cn(
        !over && "shrink-0 self-center",
        // Text takes the room its own padding leaves before the page.
        !over && (numeric ? "min-w-9" : "-ms-1.5"),
        // A figure keeps its end clear, text its start.
        over && "absolute inset-y-0 z-10 flex items-center",
        over && (numeric ? "start-2" : "end-2"),
        // The explanation's card names the page too. A pointer gets it there;
        // the cell names it for the keyboard and touch, while no card is open.
        over &&
          !isOpen &&
          "group-not-focus-within/cell-content:hidden peer-data-popup-open/source:not-focus-visible:pointer-events-none peer-data-popup-open/source:not-focus-visible:opacity-0",
      )}
      data-cited-page={placement}
      data-row-expansion-ignore
      onClick={onOpen}
      size="inline"
      variant="ghost"
    >
      <span
        className={cn(
          "text-muted-foreground hover:text-foreground text-2xs block whitespace-nowrap tabular-nums",
          over
            ? "bg-background hover:border-foreground/30 rounded-md border px-1.5 py-0.5"
            : "w-full text-end hover:underline",
        )}
      >
        {source.kind === "page"
          ? t("workspaces.pdf.selection.pageLocator", {
              page: String(source.pageNumber),
            })
          : t("common.source")}
      </span>
    </Button>
  );
};
