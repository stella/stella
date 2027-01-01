import { panic, Result } from "better-result";

import { BUNDLE_LIMITS } from "@stll/api-contract/pdf-bundle";
import { DocumentEditor, PdfSources } from "@stll/pdf-engine/content";
import { rawBytesCarrySignature } from "@stll/pdf-engine/signatures";

import {
  type BundleFailure,
  type BundleNumbering,
  bundleRequestError,
  type BundleSource,
  type PdfBundleReply,
  type PdfBundleRequest,
  validBundleRequest,
} from "./bundle-protocol";

type BundlePlan = Extract<PdfBundleRequest, { type: "bundle" }>;
type IndexRow =
  | { type: "group"; group: string }
  | { type: "document"; source: BundleSource; index: number };
const PAGE = {
  width: 595.28,
  height: 841.89,
  margin: 44,
  row: 54,
  heading: 50,
};
const coords = (left: number, top: number, right: number, bottom: number) =>
  Float64Array.of(left, top, right, bottom);

function indexPages(plan: BundlePlan) {
  const layouts: IndexRow[][] = [];
  const reserve = plan.numbering.margin + plan.numbering.size + 18;
  const top = plan.numbering.position.startsWith("top")
    ? Math.max(PAGE.margin, reserve)
    : PAGE.margin;
  const bottom = plan.numbering.position.startsWith("bottom")
    ? Math.max(PAGE.margin, reserve)
    : PAGE.margin;
  const capacity = Math.floor(
    (PAGE.height - top - bottom - PAGE.heading) / PAGE.row,
  );
  if (plan.index) {
    let rows: IndexRow[] = [];
    let group = "";
    for (const [index, source] of plan.sources.entries()) {
      const heading = source.group !== group && source.group.length > 0;
      // A section heading and the first document it introduces stay together.
      if (rows.length + (heading ? 2 : 1) > capacity) {
        layouts.push(rows);
        rows = [];
      }
      if (heading) {
        rows.push({ type: "group", group: source.group });
      }
      rows.push({ type: "document", source, index });
      group = source.group;
    }
    layouts.push(rows);
  }
  return { layouts, top };
}

const numberingLabels = (doc: DocumentEditor, n: BundleNumbering) =>
  doc.bundleNumbers(
    n.start,
    n.type === "bates" ? n.prefix : undefined,
    n.type === "bates" ? n.digits : 1,
    n.font,
    n.size,
    n.position,
    n.margin,
  );
const sourceTitle = (source: BundleSource) =>
  [source.label, source.title].filter(Boolean).join(" · ");

type FrontMatterOptions = {
  doc: DocumentEditor;
  plan: BundlePlan;
  starts: number[];
  layout: ReturnType<typeof indexPages>;
  labels: string[];
};
function frontMatter({
  doc,
  plan,
  starts,
  layout,
  labels,
}: FrontMatterOptions) {
  const titles: string[] = [];
  const targets: number[] = [];
  const groups: string[] = [];
  const mark = (title: string, page: number, group: string) => {
    titles.push(title);
    targets.push(page);
    groups.push(group);
  };
  if (plan.cover) {
    doc.bundleText(
      0,
      coords(PAGE.margin, 245, PAGE.width - PAGE.margin, 430),
      plan.title,
      32,
      true,
      false,
    );
    if (plan.subtitle) {
      doc.bundleText(
        0,
        coords(PAGE.margin, 440, PAGE.width - PAGE.margin, 610),
        plan.subtitle,
        16,
        false,
        false,
      );
    }
    mark(plan.title, 0, "");
  }
  if (plan.index) {
    mark(plan.indexTitle, plan.cover ? 1 : 0, "");
  }
  for (const [sheet, rows] of layout.layouts.entries()) {
    const page = (plan.cover ? 1 : 0) + sheet;
    doc.bundleText(
      page,
      coords(
        PAGE.margin,
        layout.top,
        PAGE.width - PAGE.margin,
        layout.top + PAGE.heading,
      ),
      plan.indexTitle,
      24,
      true,
      false,
    );
    for (const [rowIndex, row] of rows.entries()) {
      const top = layout.top + PAGE.heading + rowIndex * PAGE.row;
      const bottom = top + PAGE.row - 4;
      if (row.type === "group") {
        doc.bundleText(
          page,
          coords(PAGE.margin, top, PAGE.width - PAGE.margin, bottom),
          row.group,
          15,
          true,
          false,
        );
      } else {
        const target = starts[row.index];
        const label = target === undefined ? undefined : labels[target];
        if (target === undefined || label === undefined) {
          panic("Invalid bundle index target");
        }
        doc.bundleText(
          page,
          coords(PAGE.margin, top, 410, bottom),
          sourceTitle(row.source),
          12,
          false,
          false,
        );
        doc.bundleText(
          page,
          coords(420, top, PAGE.width - PAGE.margin, bottom),
          label,
          12,
          false,
          true,
        );
        doc.bundleLink(
          page,
          coords(PAGE.margin, top, PAGE.width - PAGE.margin, bottom),
          target,
        );
      }
    }
  }
  if (plan.bookmarks) {
    for (const [i, s] of plan.sources.entries()) {
      const page = starts[i];
      if (page === undefined) {
        panic("Missing bundle source");
      }
      mark(sourceTitle(s), page, s.group);
    }
    doc.bundleOutline(titles, Uint32Array.from(targets), groups);
  }
}

function failureCode(error: unknown): BundleFailure {
  switch (error) {
    case "encrypted":
    case "protected":
      return "protected";
    case "limit":
      return "limit";
    case "unsupported":
    case "invalid_font":
    case "invalid_pdf":
    case "truncated":
    case "unsupported_font_coverage":
    case "text_does_not_fit":
    case "invalid_document":
      return "unsupported";
    case "invalid":
    case "invalid_argument":
      return "invalid";
    default:
      return "failed";
  }
}

function finish(doc: DocumentEditor): PdfBundleReply {
  const bytes = doc.saveBundle();
  if (bytes.length > BUNDLE_LIMITS.outputBytes) {
    return { status: "failed", code: "limit" };
  }
  const { buffer, byteOffset, byteLength } = bytes;
  if (!(buffer instanceof ArrayBuffer)) {
    panic("Expected transferable PDF bytes");
  }
  return {
    status: "ready",
    bytes: new Uint8Array(buffer, byteOffset, byteLength),
  };
}

/** Runs in a disposable worker after its private Darkline instance is initialized. */
export async function buildPdfBundle(
  request: PdfBundleRequest,
): Promise<PdfBundleReply> {
  if (!validBundleRequest(request)) {
    return { status: "failed", code: "invalid" };
  }
  const code = bundleRequestError(request);
  if (code) {
    return { status: "failed", code };
  }
  const result = await Result.tryPromise({
    try: async (): Promise<PdfBundleReply> => {
      if (request.type === "bates") {
        const bytes = new Uint8Array(await request.source.arrayBuffer());
        if (rawBytesCarrySignature(bytes)) {
          return { status: "failed", code: "protected" };
        }
        using doc = new DocumentEditor(bytes);
        numberingLabels(doc, request.numbering);
        return finish(doc);
      }
      const layout = indexPages(request);
      const front = (request.cover ? 1 : 0) + layout.layouts.length;
      const starts: number[] = [];
      let total = front;
      using sources = new PdfSources();
      // Read one Blob at a time: Wasm already owns bytes for previously opened sources.
      for (const source of request.sources) {
        const bytes = new Uint8Array(await source.file.arrayBuffer());
        if (rawBytesCarrySignature(bytes)) {
          return { status: "failed", code: "protected" };
        }
        using inspected = new DocumentEditor(bytes);
        const count = inspected.bundlePageCount();
        starts.push(total);
        total += count;
        if (total > BUNDLE_LIMITS.pages) {
          return { status: "failed", code: "limit" };
        }
        sources.source(bytes);
      }
      using doc = sources.bundleDocument(front);
      const labels = numberingLabels(doc, request.numbering);
      frontMatter({ doc, plan: request, starts, layout, labels });
      return finish(doc);
    },
    catch: failureCode,
  });
  return Result.isError(result)
    ? { status: "failed", code: result.error }
    : result.value;
}
