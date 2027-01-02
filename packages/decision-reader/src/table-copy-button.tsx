import { useReaderPresentation } from "./reader-adapters";
import { tableCopyContent } from "./table-copy";
import type { TableCopyContent, TableCopyProjection } from "./table-copy";

/** Read from the page when the button is pressed, not before. */
const contentOf = (
  button: HTMLElement,
  projection: TableCopyProjection,
): TableCopyContent | null => {
  const table = button
    .closest("[data-reader-table-block]")
    ?.querySelector("table");
  return table ? tableCopyContent(table, projection) : null;
};

type TableCopyButtonProps = {
  className: string;
  name: string | undefined;
  projection: TableCopyProjection;
};

/**
 * Copies the table of its block for Word and Excel. It stands in the gap above
 * the table's upper end corner, where it covers no heading, and outside the
 * box that scrolls but above it, since that box begins in the same gap.
 */
export const TableCopyButton = ({
  className,
  name,
  projection,
}: TableCopyButtonProps) => {
  const { renderTableCopy } = useReaderPresentation();
  if (renderTableCopy === undefined) {
    return null;
  }
  return (
    <div
      className="reader-chrome relative h-0 select-none print:hidden"
      data-reader-chrome=""
    >
      <div className="absolute end-0 -bottom-3.5 z-1">
        {renderTableCopy({
          className,
          contentOf: (button) => contentOf(button, projection),
          name,
        })}
      </div>
    </div>
  );
};
