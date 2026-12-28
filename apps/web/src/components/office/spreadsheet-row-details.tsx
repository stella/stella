import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useKeyedState } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { ChevronLeftIcon, ChevronRightIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";

import { toSpreadsheetColumnName } from "./silurus-office-viewer";
import type { SheetRows } from "./silurus-office-viewer";

export const SpreadsheetRowDetails = ({
  sheet,
  selected,
}: {
  sheet: SheetRows;
  selected: number | undefined;
}) => {
  const t = useTranslations();
  const [index, jump] = useKeyedState([selected, sheet], () => {
    const active = sheet.rows.findIndex((row) => row.index === selected);
    return active !== -1 ? active : Math.min(1, sheet.rows.length - 1);
  });
  const row = sheet.rows[index];
  if (!row) {
    return null;
  }
  const headings = new Map(
    sheet.rows[0]?.cells.map((cell) => [cell.col, cell]),
  );
  const values = new Map(row.cells.map((cell) => [cell.col, cell]));
  const columns = [...new Set([...headings.keys(), ...values.keys()])]
    .filter(sheet.visible)
    .toSorted((a, b) => a - b);
  return (
    <ScrollArea className="min-h-0 flex-1" key={row.index}>
      <div className="mx-auto w-full max-w-2xl p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <Heading level={1} variant="title" aria-live="polite">
            {t("workspaces.files.rowNumber", { number: row.index })}
          </Heading>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={index === 0}
              disabledReason={t("workspaces.files.firstRow")}
              onClick={() => jump(index - 1)}
            >
              <DirectionalIcon icon={ChevronLeftIcon} />
              {t("common.previous")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={index === sheet.rows.length - 1}
              disabledReason={t("workspaces.files.lastRow")}
              onClick={() => jump(index + 1)}
            >
              {t("common.next")}
              <DirectionalIcon icon={ChevronRightIcon} />
            </Button>
          </div>
        </div>
        <div className="border-y">
          <DetailsGrid variant="list" orientation="horizontal" labelWidth="md">
            {columns.map((column) => {
              const heading = index > 0 ? headings.get(column) : undefined;
              const cell = values.get(column);
              return (
                <DetailsItem
                  key={column}
                  label={
                    <bdi>
                      {(heading && sheet.text(heading)) ||
                        toSpreadsheetColumnName(column)}
                    </bdi>
                  }
                >
                  <div className="min-w-0 text-end wrap-anywhere">
                    <bdi className="text-base font-medium tabular-nums">
                      {cell ? sheet.text(cell) : ""}
                    </bdi>
                    {cell?.formula && (
                      <div className="text-muted-foreground mt-1 text-xs">
                        <bdi dir="ltr">
                          {cell.formula.startsWith("=")
                            ? cell.formula
                            : `=${cell.formula}`}
                        </bdi>
                      </div>
                    )}
                  </div>
                </DetailsItem>
              );
            })}
          </DetailsGrid>
        </div>
      </div>
    </ScrollArea>
  );
};
