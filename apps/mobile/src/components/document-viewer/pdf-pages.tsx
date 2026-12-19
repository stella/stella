import { useRef, useState } from "react";

import { panic, Result } from "better-result";

import { NEUTRAL_COLORS } from "@stll/brand";
import init, { PdfDocument } from "@stll/pdf-engine";
import engine from "@stll/pdf-engine/darkline.wasm";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";

import { bundledFontUrl } from "@/components/dom-theme";

import { anchoredScroll, canvasScale, scaledScroll } from "./zoom";

/** The canvas showing between pages and around them, as on the web. */
const PAGE_GAP = 12;

/** The web's dark-mode page: inverted, with hues turned back. */
const DARK_PAGE_FILTER = "invert(1) hue-rotate(180deg)";

let loading: ReturnType<typeof init> | undefined;
const openDocument = async (bytes: Uint8Array) => {
  const url = bundledFontUrl(engine) ?? panic("Missing PDF engine asset");
  loading ??= init({ module_or_path: url });
  const result = await Result.tryPromise(async () => await loading);
  if (result.isErr()) {
    loading = undefined;
    return result;
  }
  return Result.try(() => new PdfDocument(bytes));
};

/**
 * A PDF drawn by Darkline, each page when it nears the screen, `zoom` times
 * the screen's width.
 */
export const PdfPages = ({
  bytes,
  clearance,
  invert,
  zoom,
  onReady,
  onFailed,
}: {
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
    ratios: number[];
  } | null>(null);
  // The pages watch how near they are to the screen within this scroller.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const painted = useRef(false);

  const failed = useLatestCallback((error: unknown) => {
    onFailed(String(error));
  });
  const pageFailed = (error: unknown) => {
    onFailed(String(error));
  };
  const pagePainted = () => {
    if (!painted.current) {
      painted.current = true;
      onReady();
    }
  };

  useExternalSyncEffect(() => {
    let current = true;
    let active: PdfDocument | undefined;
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
    painted.current = false;
    const open = async () => {
      const opened = await openDocument(bytes);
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
      active = opened.value;
      const pdf = opened.value;
      const ratios = Result.try(() =>
        Array.from(
          { length: pdf.pageCount },
          (_, index) => pdf.height(index) / pdf.width(index),
        ),
      );
      if (ratios.isErr() || ratios.value.length === 0) {
        failed("Cannot measure PDF pages");
        return;
      }
      setLayout({
        source: bytes,
        pdf,
        width: document.documentElement.clientWidth - 2 * PAGE_GAP,
        ratios: ratios.value,
      });
      window.addEventListener("resize", resized);
    };
    void open();
    return () => {
      current = false;
      window.removeEventListener("resize", resized);
      active?.free();
    };
  }, [bytes, failed]);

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
      layout.ratios.map((ratio) => ratio * layout.width * at);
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
  }, [layout, zoom]);
  const holdScroller = useComposedRefs(scrolling, setScroller);

  if (layout === null || layout.source !== bytes) {
    return null;
  }
  return (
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
        overflow: "auto",
        padding: PAGE_GAP,
        paddingBottom: PAGE_GAP + clearance,
      }}
    >
      {layout.ratios.map((ratio, index) => (
        <PdfPage
          height={ratio * layout.width * zoom}
          invert={invert}
          // Pages never reorder; the number is the page's identity.
          key={`page-${String(index + 1)}`}
          number={index + 1}
          onFailed={pageFailed}
          onPainted={pagePainted}
          pdf={layout.pdf}
          scroller={scroller}
          width={layout.width * zoom}
        />
      ))}
    </div>
  );
};

const PdfPage = ({
  invert,
  pdf,
  number,
  width,
  height,
  scroller,
  onPainted,
  onFailed,
}: {
  invert: boolean;
  pdf: PdfDocument;
  number: number;
  width: number;
  height: number;
  scroller: HTMLDivElement | null;
  onPainted: () => void;
  onFailed: (error: unknown) => void;
}) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const painted = useLatestCallback(onPainted);
  const failed = useLatestCallback(onFailed);

  useExternalSyncEffect(() => {
    const element = canvas.current;
    if (element === null || scroller === null) {
      return undefined;
    }
    let frame = 0;
    let drawn = false;
    const draw = () => {
      const index = number - 1;
      const pageWidth = pdf.width(index);
      const pageHeight = pdf.height(index);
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
    const near = new IntersectionObserver(
      (entries) => {
        if (drawn || !entries.some((entry) => entry.isIntersecting)) {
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
        if (drawn && !entries.some((entry) => entry.isIntersecting)) {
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
      near.disconnect();
      far.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [pdf, number, width, scroller, painted, failed]);

  return (
    <canvas
      ref={canvas}
      style={{
        background: NEUTRAL_COLORS.white,
        boxShadow: "0 0 0 1px var(--border)",
        display: "block",
        filter: invert ? DARK_PAGE_FILTER : "none",
        height,
        // A page narrower than the screen sits in its middle.
        margin: `0 auto ${String(PAGE_GAP)}px`,
        width,
      }}
    />
  );
};
