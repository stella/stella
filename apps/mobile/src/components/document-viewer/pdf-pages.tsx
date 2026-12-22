import { memo, useRef, useState } from "react";

import { panic, Result } from "better-result";

import { NEUTRAL_COLORS } from "@stll/brand";
import { pushEach } from "@stll/collections";
import init, { PdfDocument } from "@stll/pdf-engine";
import { readPageLines } from "@stll/pdf-engine/lines";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { useObservedValue } from "@stll/ui/effects-dom";
import { useComposedRefs } from "@stll/ui/effects-refs";

import { readBundledAsset } from "./chunks";
import type { ReadAsset } from "./chunks";
import type { FindRequest, ReportFind } from "./find";
import { pageMatches, PDF_FIND_LIMIT, pdfHitIndex } from "./pdf-find";
import type { PdfHit } from "./pdf-find";
import { startPdfLayout, visiblePdfPage } from "./pdf-layout";
import type { PdfBatch } from "./pdf-layout";
import { anchoredScroll, canvasScale, scaledScroll } from "./zoom";

/** The canvas showing between pages and around them, as on the web. */
const PAGE_GAP = 12;

/** The web's dark-mode page: inverted, with hues turned back. */
const DARK_PAGE_FILTER = "invert(1) hue-rotate(180deg)";

let loading: ReturnType<typeof init> | undefined;
const openDocument = async (bytes: Uint8Array, read: ReadAsset) => {
  loading ??= init({ module_or_path: readBundledAsset(read) });
  const current = loading;
  const result = await Result.tryPromise(async () => await current);
  if (result.isErr()) {
    if (loading === current) {
      loading = undefined;
    }
    return result;
  }
  return Result.try(() => new PdfDocument(bytes));
};

type PdfSearch = {
  pdf: PdfDocument;
  query: string;
  matches: { hits: PdfHit[]; truncated: boolean } | null;
};

const usePdfFind = (
  pdf: PdfDocument | null,
  { query, step }: FindRequest,
  onFound: ReportFind,
) => {
  const report = useLatestCallback(onFound);
  const [search, setSearch] = useState<PdfSearch | null>(null);
  const current = search?.pdf === pdf && search.query === query ? search : null;

  // Navigation and resizing reuse the completed scan. Yield after each page so
  // clearing Find or replacing the document can cancel before the next read.
  useExternalSyncEffect(() => {
    if (pdf === null || query === "") {
      return undefined;
    }
    const hits: PdfHit[] = [];
    let page = 0;
    const scan = () => {
      const result = Result.try(() => {
        pushEach(
          hits,
          pageMatches({
            page,
            pageWidth: pdf.width(page),
            lines: readPageLines(pdf, page),
            query,
            remaining: PDF_FIND_LIMIT - hits.length,
          }),
        );
        page += 1;
        return page === pdf.pageCount || hits.length > PDF_FIND_LIMIT;
      });
      if (result.isErr()) {
        setSearch({ pdf, query, matches: null });
      } else if (result.value) {
        const truncated = hits.length > PDF_FIND_LIMIT;
        setSearch({
          pdf,
          query,
          matches: { hits: hits.slice(0, PDF_FIND_LIMIT), truncated },
        });
      } else {
        timer = window.setTimeout(scan, 0);
      }
    };
    let timer = window.setTimeout(scan, 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [pdf, query]);

  const total = current?.matches?.hits.length ?? 0;
  const index = pdfHitIndex({ step, total });
  useExternalSyncEffect(() => {
    if (current !== null) {
      report(
        { query, step },
        current.matches === null
          ? null
          : {
              index,
              total,
              truncated: current.matches.truncated,
            },
      );
    }
  }, [current, index, query, report, step, total]);
  return current?.matches?.hits.at(index);
};

/**
 * A PDF drawn by Darkline, each page when it nears the screen, `zoom` times
 * the screen's width.
 */
export const PdfPages = ({
  locale,
  readEngine,
  find,
  onFound,
  bytes,
  clearance,
  invert,
  zoom,
  onReady,
  onFailed,
}: {
  locale: string;
  readEngine: ReadAsset | undefined;
  find: FindRequest;
  onFound: ReportFind;
  bytes: Uint8Array;
  /** Room under the last page, in CSS pixels, for what the app floats there. */
  clearance: number;
  /** Draw the pages inverted, as the web does in dark mode. */
  invert: boolean;
  /** The pages' width as a factor of the screen's (see ./zoom.ts). */
  zoom: number;
  onReady: () => void;
  onFailed: (message: string) => void;
}) => {
  const [layout, setLayout] = useState<{
    source: Uint8Array;
    pdf: PdfDocument;
    width: number;
    total: number;
    batches: readonly PdfBatch[];
    painted: () => void;
  } | null>(null);
  // The pages watch how near they are to the screen within this scroller.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const ready = useLatestCallback(onReady);

  const read = useLatestCallback(
    async (offset: number, length: number) =>
      await (readEngine ?? panic("Missing PDF asset reader"))(offset, length),
  );
  const failed = useLatestCallback((error: unknown) => {
    onFailed(String(error));
  });
  useExternalSyncEffect(() => {
    let current = true;
    let dispose: (() => void) | undefined;
    const resized = () => {
      setLayout((previous) =>
        previous === null
          ? null
          : {
              ...previous,
              width: document.documentElement.clientWidth - 2 * PAGE_GAP,
            },
      );
    };
    const open = async () => {
      const opened = await openDocument(bytes, read);
      if (opened.isErr()) {
        if (current) {
          failed(opened.error);
        }
        return;
      }
      if (!current) {
        opened.value.free();
        return;
      }
      const pdf = opened.value;
      dispose = startPdfLayout({
        pdf,
        ready,
        failed,
        append: (batch, painted, total) => {
          if (batch.start === 0) {
            setLayout({
              source: bytes,
              pdf,
              width: document.documentElement.clientWidth - 2 * PAGE_GAP,
              total,
              batches: [batch],
              painted,
            });
            return;
          }
          setLayout((previous) =>
            previous?.pdf === pdf
              ? { ...previous, batches: [...previous.batches, batch] }
              : previous,
          );
        },
      });
      window.addEventListener("resize", resized);
    };
    void open();
    return () => {
      current = false;
      window.removeEventListener("resize", resized);
      dispose?.();
    };
  }, [bytes, failed, read, ready]);

  // A new zoom keeps the point at the middle of the screen on the same spot
  // of the same page. The offsets are read as the person scrolls, before a
  // zoom out shortens the pages and the browser clamps them.
  const scrolling = useRef<HTMLDivElement | null>(null);
  const scrolled = useRef({ top: 0, left: 0 });
  const shownZoom = useRef(zoom);
  useLayoutSyncEffect(() => {
    const previous = shownZoom.current;
    shownZoom.current = zoom;
    const box = scrolling.current;
    if (box === null || layout === null || zoom === previous) {
      return;
    }
    const heights = (at: number) =>
      layout.batches.flatMap(({ pages }) =>
        pages.map(({ width, height }) => (height / width) * layout.width * at),
      );
    box.scrollTop = anchoredScroll({
      offset: scrolled.current.top,
      viewport: box.clientHeight,
      lead: PAGE_GAP,
      gap: PAGE_GAP,
      before: heights(previous),
      after: heights(zoom),
    });
    box.scrollLeft = scaledScroll({
      offset: scrolled.current.left,
      viewport: box.clientWidth,
      ratio: zoom / previous,
      lead: PAGE_GAP,
    });
    scrolled.current = { top: box.scrollTop, left: box.scrollLeft };
  }, [layout, zoom]);
  const holdScroller = useComposedRefs(scrolling, setScroller);
  const hit = usePdfFind(
    layout?.source === bytes ? layout.pdf : null,
    find,
    onFound,
  );

  if (layout === null || layout.source !== bytes) {
    return null;
  }
  return (
    <>
      <div
        onScroll={(event) => {
          scrolled.current = {
            top: event.currentTarget.scrollTop,
            left: event.currentTarget.scrollLeft,
          };
        }}
        ref={holdScroller}
        style={{
          height: "100%",
          boxSizing: "border-box",
          overflow: "auto",
          padding: PAGE_GAP,
          paddingBottom: PAGE_GAP + clearance,
        }}
      >
        {layout.batches.map((batch) => (
          <PdfPageBatch
            key={batch.start}
            batch={batch}
            hit={hit}
            invert={invert}
            onFailed={failed}
            onPainted={layout.painted}
            pdf={layout.pdf}
            scroller={scroller}
            width={layout.width * zoom}
          />
        ))}
      </div>
      {layout.total > 1 ? (
        <PdfPosition scroller={scroller} total={layout.total} locale={locale} />
      ) : null}
    </>
  );
};

const observePosition = (box: HTMLDivElement, emit: (page: number) => void) => {
  const update = () => {
    const origin = box.getBoundingClientRect().top - box.scrollTop;
    emit(
      visiblePdfPage({
        count: box.children.length,
        top: (index) => {
          const page = box.children.item(index) ?? panic("Missing PDF page");
          return page.getBoundingClientRect().top - origin;
        },
        viewport: box.clientHeight,
        offset: box.scrollTop,
        extent: box.scrollHeight,
      }),
    );
  };
  const resized = new ResizeObserver(update);
  resized.observe(box);
  box.addEventListener("scroll", update, { passive: true });
  update();
  return () => {
    resized.disconnect();
    box.removeEventListener("scroll", update);
  };
};

const PdfPosition = ({
  scroller,
  total,
  locale,
}: {
  scroller: HTMLDivElement | null;
  total: number;
  locale: string;
}) => {
  const page = useObservedValue(scroller, observePosition, [], 1);
  const number = new Intl.NumberFormat(locale, { useGrouping: false });
  const label = `${number.format(page)} / ${number.format(total)}`;
  return (
    <output
      aria-label={label}
      dir="ltr"
      id="pdf-page-position"
      style={{
        position: "fixed",
        insetInlineEnd: PAGE_GAP,
        top: PAGE_GAP,
        pointerEvents: "none",
        background: "var(--card)",
        color: "var(--card-foreground)",
        border: "1px solid var(--border)",
        borderRadius: 16,
        padding: "4px 10px",
        font: "500 14px system-ui",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {label}
    </output>
  );
};

type PageProps = {
  hit: PdfHit | undefined;
  invert: boolean;
  pdf: PdfDocument;
  width: number;
  scroller: HTMLDivElement | null;
  onPainted: () => void;
  onFailed: (error: unknown) => void;
};

// Adding a batch must not revisit every canvas already mounted.
const PdfPageBatch = memo(
  ({ batch, hit, ...props }: PageProps & { batch: PdfBatch }) =>
    batch.pages.map((size, offset) => {
      const index = batch.start + offset;
      return (
        <PdfPage
          {...props}
          key={index}
          number={index + 1}
          size={size}
          hit={hit?.page === index ? hit : undefined}
        />
      );
    }),
);

const PdfPage = ({
  hit,
  invert,
  pdf,
  number,
  width,
  size: { width: pageWidth, height: pageHeight },
  scroller,
  onPainted,
  onFailed,
}: PageProps & {
  number: number;
  size: PdfBatch["pages"][number];
}) => {
  const height = (pageHeight / pageWidth) * width;
  const canvas = useRef<HTMLCanvasElement>(null);
  const painted = useLatestCallback(onPainted);
  const failed = useLatestCallback(onFailed);

  useExternalSyncEffect(() => {
    const element = canvas.current;
    if (element === null || scroller === null) {
      return undefined;
    }
    let current = true;
    let frame = 0;
    let drawn = false;
    const draw = () => {
      const index = number - 1;
      const scale = canvasScale({
        cssWidth: width,
        pageWidth,
        pageHeight,
        pixelRatio: window.devicePixelRatio,
      });
      element.width = Math.max(1, Math.floor(pageWidth * scale));
      element.height = Math.max(1, Math.floor(pageHeight * scale));
      const context = element.getContext("2d") ?? panic("Missing PDF canvas");
      const pixels = pdf.render(index, element.width, element.height);
      const image = new ImageData(
        new Uint8ClampedArray(pixels),
        element.width,
        element.height,
      );
      context.putImageData(image, 0, 0);
      painted();
    };
    // An iPhone page's canvas holds several megabytes, so a page far from the
    // screen gives it back and draws again when it nears. A zero-sized canvas
    // keeps the page's place by its style.
    const release = () => {
      drawn = false;
      cancelAnimationFrame(frame);
      element.width = 0;
      element.height = 0;
    };
    // Draw the opening page before waiting on WebKit's visibility events.
    // Once open, zoom and scroll keep using the normal visibility window.
    if (number === 1 && scroller.scrollTop === 0 && width > 0) {
      drawn = true;
      const result = Result.try(draw);
      if (result.isErr()) {
        failed(result.error);
        return undefined;
      }
    }
    const near = new IntersectionObserver(
      (entries) => {
        if (
          !current ||
          drawn ||
          !entries.some((entry) => entry.isIntersecting)
        ) {
          return;
        }
        drawn = true;
        frame = requestAnimationFrame(() => {
          const result = Result.try(draw);
          if (result.isErr()) {
            failed(result.error);
          }
        });
      },
      // Draw a screen ahead, so scrolling meets drawn pages.
      { root: scroller, rootMargin: "100% 0px" },
    );
    const far = new IntersectionObserver(
      (entries) => {
        if (
          current &&
          drawn &&
          !entries.some((entry) => entry.isIntersecting)
        ) {
          release();
        }
      },
      // A screen beyond where pages draw, so a page at the edge does not
      // draw and release with every small scroll.
      { root: scroller, rootMargin: "200% 0px" },
    );
    near.observe(element);
    far.observe(element);
    return () => {
      current = false;
      near.disconnect();
      far.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [pdf, number, width, pageWidth, pageHeight, scroller, painted, failed]);

  const firstMark = useRef<HTMLDivElement>(null);
  useLayoutSyncEffect(() => {
    firstMark.current?.scrollIntoView({ block: "center", inline: "center" });
  }, [hit]);

  return (
    <div
      style={{
        position: "relative",
        height,
        margin: `0 auto ${String(PAGE_GAP)}px`,
        width,
      }}
    >
      <canvas
        ref={canvas}
        style={{
          background: NEUTRAL_COLORS.white,
          boxShadow: "0 0 0 1px var(--border)",
          display: "block",
          filter: invert ? DARK_PAGE_FILTER : "none",
          height,
          width,
        }}
      />
      {hit?.boxes.map((box, index) => (
        <div
          aria-hidden
          key={`${String(box.y)}-${String(box.x)}-${String(index)}`}
          ref={index === 0 ? firstMark : null}
          style={{
            position: "absolute",
            pointerEvents: "none",
            background: "var(--highlight)",
            top: box.y * width,
            left: box.x * width,
            height: box.height * width,
            width: box.width * width,
          }}
        />
      ))}
    </div>
  );
};
