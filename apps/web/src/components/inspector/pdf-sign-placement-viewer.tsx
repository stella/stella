import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";

import {
  PdfSignPlacementControls,
  PdfSignPlacementPage,
  placeDefaultStamp,
} from "@/components/inspector/pdf-sign-placement";
import {
  attachPdfSignViewer,
  usePdfSignPlacementStore,
} from "@/components/inspector/pdf-sign-placement-store";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { usePDFStore, usePDFStoreApi } from "@/lib/pdf/pdf-context";

// The placement surface and controls, bound to the PDF viewer they sit in.
// Kept apart from them so the placement itself renders without a viewer.

/** Whether the viewer shows this file's own pages, which a stamp can land on. */
const useShowsOwnPages = () =>
  usePDFStore((state) => state.document?.pageSource === "document");

const useIsPlacing = (fieldId: string) =>
  usePdfSignPlacementStore((state) => state.session?.fieldId === fieldId);

type PdfSignPlacementLayerProps = {
  savedFieldId?: string | undefined;
  pageId: string;
};

/**
 * Over one rendered page while its file's stamp is being placed: drag on the
 * page to draw the stamp, then move or resize it. Renders nothing otherwise,
 * so the viewer's own text selection and marks work as usual.
 */
export const PdfSignPlacementLayer = ({
  pageId,
  savedFieldId,
}: PdfSignPlacementLayerProps) => {
  const fieldId = usePDFStore((state) => state.fieldId);
  const pageInfo = usePDFStore((state) => state.pages.get(pageId));
  const showsOwnPages = useShowsOwnPages();
  const isPlacing = useIsPlacing(savedFieldId ?? fieldId);

  if (!isPlacing || !showsOwnPages || pageInfo === undefined) {
    return null;
  }

  return (
    <PdfSignPlacementPage
      // pdf.js applies the page's rotation and crop box, so its scale-1
      // viewport is the displayed page in points, as the API measures it.
      page={{
        height: pageInfo.originalHeight,
        width: pageInfo.originalWidth,
      }}
      pageIndex={pageInfo.proxy.pageNumber - 1}
    />
  );
};

type PdfSignPlacementBarProps = {
  fieldId: string;
};

/**
 * The placement's controls over the viewer of `fieldId`, while its stamp is
 * being placed. Placement ends once no viewer of the file is left.
 */
export const PdfSignPlacementBar = ({ fieldId }: PdfSignPlacementBarProps) => {
  useMountEffect(() => attachPdfSignViewer(fieldId));
  const isPlacing = useIsPlacing(fieldId);
  const showsOwnPages = useShowsOwnPages();
  const pdfDocument = usePDFStore((state) => state.document);
  const lastPageId =
    pdfDocument?.pageSource === "document"
      ? pdfDocument.getPageIdForNumber(pdfDocument.pageCount)
      : undefined;
  const pdfStore = usePDFStoreApi();
  const tErrors = useTranslations("errors");

  if (!isPlacing) {
    return null;
  }

  const placeOnLastPage = () => {
    const { session } = usePdfSignPlacementStore.getState();
    if (
      lastPageId === undefined ||
      pdfDocument === null ||
      session?.fieldId !== fieldId
    ) {
      return;
    }
    detached(
      (async () => {
        const pageResult = await pdfDocument.loadPage(lastPageId);
        const viewer = pdfStore.getState();
        if (
          viewer.document !== pdfDocument ||
          usePdfSignPlacementStore.getState().session !== session
        ) {
          return;
        }
        if (Result.isError(pageResult)) {
          notifyUserError(pageResult.error, tErrors("actionFailed"));
          return;
        }
        const pageInfo = pageResult.value;
        placeDefaultStamp({
          page: {
            height: pageInfo.originalHeight,
            width: pageInfo.originalWidth,
          },
          pageIndex: pageInfo.proxy.pageNumber - 1,
        });
        viewer.setScrollTo({ pageId: lastPageId });
      })(),
      "pdf-sign-placement.load-last-page",
    );
  };

  return (
    <PdfSignPlacementControls
      onPlaceOnLastPage={lastPageId === undefined ? undefined : placeOnLastPage}
      showsOwnPages={showsOwnPages}
    />
  );
};
