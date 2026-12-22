import { panic } from "better-result";

import { PdfSources } from "@stll/pdf-engine/editor";
import type { PageEditor } from "@stll/pdf-engine/editor";
import type { CleanedScanImage } from "@stll/scan-engine/types";

import { ClientOperationError } from "@/lib/errors/client";

import { placeCleanScan } from "./clean-scan-placement";
import type {
  NormalizedCrop,
  PagePlanEntry,
  PageTransformRequest,
} from "./page-editor-protocol";

const sourceCrop = (
  crop: NormalizedCrop,
  rotation: PagePlanEntry["rotation"],
) => {
  switch (rotation) {
    case 0:
      return crop;
    case 90:
      return {
        x: 1 - crop.y - crop.height,
        y: crop.x,
        width: crop.height,
        height: crop.width,
      };
    case 180:
      return {
        x: 1 - crop.x - crop.width,
        y: 1 - crop.y - crop.height,
        width: crop.width,
        height: crop.height,
      };
    case 270:
      return {
        x: crop.y,
        y: 1 - crop.x - crop.width,
        width: crop.height,
        height: crop.width,
      };
    default: {
      rotation satisfies never;
      return panic(`Unhandled rotation: ${String(rotation)}`);
    }
  }
};

/**
 * Binary scans hold only 0 and 255, so they pack to one bit per pixel; PDF
 * rows start on a byte boundary and a set bit is white in DeviceGray.
 */
const packBinaryRows = ({ height, pixels, width }: CleanedScanImage) => {
  const rowBytes = Math.ceil(width / 8);
  const packed = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    for (let column = 0; column < rowBytes; column += 1) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit += 1) {
        const x = column * 8 + bit;
        const white = x < width && (pixels[y * width + x] ?? 0) >= 128;
        byte = byte * 2 + (white ? 1 : 0);
      }
      packed[y * rowBytes + column] = byte;
    }
  }
  return packed;
};

const transformError = (message: string) =>
  new ClientOperationError({ action: "transform-pdf-pages", message });

const appendPage = (
  output: PageEditor,
  source: number,
  plan: PagePlanEntry,
  embedded: Map<CleanedScanImage, number>,
) => {
  const box = plan.crop && sourceCrop(plan.crop, plan.rotation);
  const crop = box
    ? Float64Array.of(box.x, box.y, box.width, box.height)
    : new Float64Array();
  const scan = plan.scan;
  if (!scan) {
    output.page(
      source,
      plan.sourcePageIndex,
      plan.rotation,
      crop,
      undefined,
      new Float64Array(),
    );
    return;
  }
  const image = scan.image;
  let index = embedded.get(image);
  if (index === undefined) {
    const binary = image.format === "binary";
    index = output.image(
      image.width,
      image.height,
      binary,
      binary ? packBinaryRows(image) : image.pixels,
    );
    embedded.set(image, index);
  }
  const placement = placeCleanScan(scan, plan.rotation);
  const { x, y, width, height } = placement.image;
  output.page(
    source,
    plan.sourcePageIndex,
    placement.box.rotation,
    crop,
    index,
    Float64Array.of(
      placement.box.widthPoints,
      placement.box.heightPoints,
      x,
      y,
      width,
      height,
    ),
  );
};

const assemble = (
  inputs: PdfSources,
  loaded: ReadonlyMap<string, number>,
  pageById: ReadonlyMap<string, PagePlanEntry>,
  pageIds: readonly string[],
) => {
  const output = inputs.output();
  const embedded = new Map<CleanedScanImage, number>();
  let saving = false;
  try {
    for (const id of pageIds) {
      const plan = pageById.get(id);
      if (!plan) {
        throw transformError("Output references an unknown page");
      }
      const source = loaded.get(plan.sourceId);
      if (source === undefined) {
        throw transformError("Page references an unknown source");
      }
      appendPage(output, source, plan, embedded);
    }
    // save consumes the editor, including on an unsuccessful rewrite.
    saving = true;
    return output.save();
  } finally {
    if (!saving) {
      output.free();
    }
  }
};

export const transformPagePlan = ({
  sources,
  pages,
  outputs,
}: Pick<
  PageTransformRequest,
  "sources" | "pages" | "outputs"
>): Uint8Array[] => {
  const inputs = new PdfSources();
  try {
    const loaded = new Map<string, number>();
    for (const source of sources) {
      loaded.set(source.id, inputs.source(new Uint8Array(source.bytes)));
    }
    const pageById = new Map<string, PagePlanEntry>();
    for (const page of pages) {
      if (pageById.has(page.id)) {
        throw transformError("Duplicate page identifier");
      }
      if (!loaded.has(page.sourceId)) {
        throw transformError("Page references an unknown source");
      }
      pageById.set(page.id, page);
    }
    return outputs.map((ids) => assemble(inputs, loaded, pageById, ids));
  } finally {
    inputs.free();
  }
};
