import type { ReactNode } from "react";
/**
 * Where a list item's source points: its document and, in a PDF, the page.
 * Shared by the list's source panel and the anchor facts of a verification.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { TruncatedText } from "@stll/ui/truncated-text";

import { openSourceFile } from "@/components/workspaces/list-source.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import type { LegalListSourceLocator } from "@/lib/api-contract";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import { useWorkspaceViewParams } from "@/lib/workspaces/use-workspace-view-params";

type SourceLocatorLabelProps = {
  locator: LegalListSourceLocator;
  /** Null when the caller does not know it; the label then says "Document". */
  documentName?: string | null;
  /** How the document's name is drawn inside the label. */
  renderName?: (name: ReactNode) => ReactNode;
};

const plainName = (name: ReactNode): ReactNode => <BidiText>{name}</BidiText>;

// Annotated, not inferred: React 19's `ReactNode` admits a promise, so
// `t.rich`'s inferred return reads as a maybe-async function.
export const SourceLocatorLabel = ({
  locator,
  documentName = null,
  renderName = plainName,
}: SourceLocatorLabelProps): ReactNode => {
  const t = useTranslations();
  const format = useFormatter();
  const name = documentName ?? t("common.document");
  switch (locator.type) {
    case "pdf-page": {
      return t.rich("common.documentPage", {
        bdi: renderName,
        document: name,
        page: format.number(locator.pageNumber),
      });
    }
    case "docx-block": {
      return renderName(documentName ?? locator.blockId);
    }
    case "document": {
      return renderName(name);
    }
    default: {
      locator satisfies never;
      return panic("Unhandled source locator");
    }
  }
};

const shortenedName = (name: ReactNode): ReactNode => (
  <TruncatedText className="min-w-0" render={<BidiText as="span" />}>
    {name}
  </TruncatedText>
);

/** The label on one line: a long file name gives way, the page never does. */
export const SourceLocatorLine = (
  props: Omit<SourceLocatorLabelProps, "renderName">,
) => (
  <span className="flex min-w-0 whitespace-pre">
    <SourceLocatorLabel {...props} renderName={shortenedName} />
  </span>
);

/** The page a locator opens its document at, if it names one. */
export const sourceLocatorPage = (
  locator: LegalListSourceLocator,
): number | undefined =>
  locator.type === "pdf-page" ? locator.pageNumber : undefined;

/** Opens a source's document in the matter's viewer, at the page it cites. */
export const useOpenSourceDocument = (workspaceId: string) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const viewParams = useWorkspaceViewParams(workspaceId);
  return (entityId: string, pdfPage?: number) => {
    detached(
      (async () => {
        const result = await openSourceFile({
          load: async () =>
            await queryClient.query(entityOptions(workspaceId, entityId)),
          navigate: async (fieldId) => {
            await navigate({
              to: "/workspaces/$workspaceId/$viewId/document",
              params: viewParams,
              search: {
                entity: entityId,
                field: fieldId,
                ...(pdfPage === undefined ? {} : { pdfPage }),
              },
            });
          },
        });
        if (Result.isError(result)) {
          getAnalytics().captureError(result.error, {
            fingerprintKey: "useOpenSourceDocument:failure",
            scope: {
              type: "handler",
              handlerId: "useOpenSourceDocument:failure",
            },
          });
          notifyUserError(result.error, t("errors.actionFailed"));
        }
      })(),
      "list-source.open-document",
    );
  };
};
