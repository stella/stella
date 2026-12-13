import type { PageViewport } from "@/lib/pdf/pdfjs-loader";
import { approximateFraction, floorToMultiple } from "@/lib/pdf/pdfjs-utils";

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

// this follows what mozilla pdf viewer does
export const getCanvasSize = (viewport: PageViewport) => {
  const dpr = getDevicePixelRatio();
  const [roundX] = approximateFraction(dpr);

  const width = floorToMultiple(Math.fround(viewport.width * dpr), roundX);
  const height = floorToMultiple(Math.fround(viewport.height * dpr), roundX);

  return { width, height };
};

// this follows what mozilla pdf viewer does
export const getCanvasTransform = () => {
  const dpr = getDevicePixelRatio();

  return [dpr, 0, 0, dpr, 0, 0];
};
