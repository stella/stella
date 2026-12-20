import type { PageViewport } from "@/lib/pdf/viewer-loader";

export const getPageId = (instanceId: string, pageNumber: number): string =>
  `${instanceId}-page-${pageNumber}`;

type GetPDFPageIdByNumberArgs = {
  fieldId: string;
  pageCount: number;
  pageNumber: number;
};

export const getPDFPageIdByNumber = ({
  fieldId,
  pageCount,
  pageNumber,
}: GetPDFPageIdByNumberArgs): string | undefined =>
  Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= pageCount
    ? getPageId(fieldId, pageNumber)
    : undefined;

export const getDevicePixelRatio = () => {
  if (typeof window.devicePixelRatio !== "number") {
    return 1;
  }

  return window.devicePixelRatio;
};

// Keep large zoom levels inside the shared renderer's pixel budget.
export const getCanvasSize = ({ width, height }: PageViewport) => {
  const scale = Math.min(
    getDevicePixelRatio(),
    Math.sqrt(16_777_216 / (width * height)),
  );
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
};
