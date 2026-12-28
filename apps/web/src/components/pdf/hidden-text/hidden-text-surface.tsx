import { type ReactNode, useState } from "react";

import { useQuery } from "@tanstack/react-query";

import { HiddenTextNotice } from "@/components/pdf/hidden-text/hidden-text-notice";
import { HiddenTextContext } from "@/components/pdf/hidden-text/hidden-text-page-layer";
import { usePDFStore } from "@/lib/pdf/pdf-context";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  hiddenTextOptions,
  hiddenTextView,
} from "@/lib/workspaces/queries/hidden-text";
import type { HiddenTextFinding } from "@/lib/workspaces/queries/hidden-text";

type HiddenTextSurfaceProps = {
  /** The viewer; its pages outline the hidden text once it is shown. */
  children: ReactNode;
  /** Empty for a file that is no document of a matter. */
  entityId: string;
  fileFieldId: string;
  /** The viewer's controls float over its top inline-end corner. */
  underOverlayBar: boolean;
  workspaceId: string;
};

/** A PDF viewer under the line that names the text its pages hide. */
export const HiddenTextSurface = ({
  children,
  entityId,
  fileFieldId,
  underOverlayBar,
  workspaceId,
}: HiddenTextSurfaceProps) => {
  const view = hiddenTextView(
    useQuery({
      ...hiddenTextOptions({ entityId, fieldId: fileFieldId, workspaceId }),
      enabled: entityId !== "",
    }),
  );
  useQueryViewError(view, "HiddenTextSurface:hidden-text");
  // Asked for one file; another one in the same viewer starts closed.
  const [openFieldId, setOpenFieldId] = useState<string | null>(null);
  const open = openFieldId === fileFieldId;
  const pdfDocument = usePDFStore((state) => state.document);
  const setScrollTo = usePDFStore((state) => state.setScrollTo);

  // The check describes the file's own pages: not the PDFs a portfolio holds,
  // nor the file the viewer still shows while the next one loads.
  const findings =
    pdfDocument?.pageSource === "document" &&
    pdfDocument.fileId === fileFieldId &&
    view.type === "items" &&
    view.items.status === "found"
      ? view.items.findings
      : null;

  const showOnPage = ({ box, pageNumber }: HiddenTextFinding) => {
    if (pdfDocument && pageNumber <= pdfDocument.pageCount) {
      setScrollTo({
        pageId: pdfDocument.getPageIdForNumber(pageNumber),
        target: { kind: "displayedBox", box },
      });
    }
  };

  return (
    <div className="flex h-full min-w-0 flex-col">
      {findings === null ? null : (
        <HiddenTextNotice
          findings={findings}
          key={fileFieldId}
          onOpenChange={(next) => setOpenFieldId(next ? fileFieldId : null)}
          onShowOnPage={showOnPage}
          open={open}
          underOverlayBar={underOverlayBar}
        />
      )}
      <HiddenTextContext
        value={
          open && findings !== null
            ? {
                findingsByPage: Map.groupBy(
                  findings.hidden,
                  (finding) => finding.pageNumber,
                ),
                pageNumberOf: (pageId) =>
                  pdfDocument?.getPageNumberForId(pageId) ?? null,
              }
            : null
        }
      >
        {children}
      </HiddenTextContext>
    </div>
  );
};
