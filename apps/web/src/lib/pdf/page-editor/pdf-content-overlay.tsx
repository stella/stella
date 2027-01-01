import { type PointerEvent, useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { openFilePicker } from "@stll/ui/file-picker";
import { Textarea } from "@stll/ui/textarea";

import type {
  Bounds,
  PlacedImage,
  Shape,
  TextRun,
  TextStyle,
} from "@/lib/pdf/page-editor/content-edit";
import { createUuid } from "@/lib/uuid";

import { orderedBounds } from "./pdf-content-history";
import {
  draftChanged,
  type usePDFContentSession,
} from "./use-pdf-content-session";

export type ContentTool = "editText" | "text" | "image" | "images" | Shape;
type OverlayProps = {
  width: number;
  height: number;
  tool: ContentTool;
  session: ReturnType<typeof usePDFContentSession>;
  size: number;
  bold: boolean;
  italic: boolean;
  apply: () => void;
  caret: number | undefined;
};
type Stroke = {
  bounds: Bounds;
  points: number[];
  image: PlacedImage | null;
  resize?: boolean;
};
const placement = ([left, top, right, bottom]: Bounds) => ({
  left,
  top,
  width: right - left,
  height: bottom - top,
});

// A style change in the writer selects Liberation Sans. Otherwise use the
// PDF family, with metric-compatible faces for the standard PDF fonts.
const draftFontFamily = (run: TextRun | null, style: TextStyle) => {
  const sans = 'Arial, "Liberation Sans", sans-serif';
  if (!run || run.bold !== style.bold || run.italic !== style.italic) {
    return sans;
  }
  if (/^(?:Times|LiberationSerif)/iu.test(run.font)) {
    return '"Times New Roman", "Liberation Serif", serif';
  }
  if (/^(?:Courier|LiberationMono)/iu.test(run.font)) {
    return '"Courier New", "Liberation Mono", monospace';
  }
  if (/^(?:Helvetica|Arial|LiberationSans)/iu.test(run.font)) {
    return sans;
  }
  const family = run.font.replace(
    /[-,](?:Regular|Bold|Italic|Oblique|Roman).*$/iu,
    "",
  );
  return family ? `"${CSS.escape(family)}", ${sans}` : sans;
};

const imageAccept = "image/png,image/jpeg";

const moved = (
  { bounds: [x, y, u, w], image, resize }: Stroke,
  width: number,
  height: number,
): Bounds => {
  if (!image) {
    return [x, y, u, w];
  }
  const [left, top, right, bottom] = image.bounds;
  if (resize) {
    return [
      left,
      top,
      Math.min(width, Math.max(left + 1, u)),
      Math.min(height, Math.max(top + 1, w)),
    ];
  }
  const dx = Math.max(-left, Math.min(width - right, u - x));
  const dy = Math.max(-top, Math.min(height - bottom, w - y));
  return [left + dx, top + dy, right + dx, bottom + dy];
};

export const PDFContentOverlay = ({
  width,
  height,
  tool,
  session,
  size,
  bold,
  italic,
  apply,
  caret,
}: OverlayProps) => {
  const focused = useRef<HTMLTextAreaElement | null>(null);
  const focusDraft = (node: HTMLTextAreaElement | null) => {
    if (!node || focused.current === node) {
      return;
    }
    focused.current = node;
    node.focus({ preventScroll: true });
    if (caret !== undefined) {
      node.setSelectionRange(caret, caret);
    }
  };
  const t = useTranslations("workspaces.pdf.contentEditor");
  const [stroke, setStroke] = useState<Stroke | null>(null);
  const { draft, updateDraft, run, inspection } = session;
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(
        0,
        Math.min(width, ((event.clientX - rect.left) * width) / rect.width),
      ),
      y: Math.max(
        0,
        Math.min(height, ((event.clientY - rect.top) * height) / rect.height),
      ),
    };
  };
  if (draft) {
    const rect = placement(draft.bounds);
    const vertical = Math.abs(Math.sin(draft.angle)) > 0.7;
    const w = vertical ? rect.height : rect.width;
    const h = Math.max(vertical ? rect.width : rect.height, size * 1.5);
    const box = {
      left: rect.left + (rect.width - w) / 2,
      top: rect.top + (rect.height - h) / 2,
      width: w,
      height: h,
      transform: `rotate(${draft.angle}rad)`,
    };
    const added = draft.original === null;
    // Leave the actual PDF glyphs visible until the first change. The input
    // supplies the caret and selection even for an embedded subset font.
    const showOriginal = !added && !draftChanged(draft);
    return (
      <div
        className="bg-background ring-primary pointer-events-auto absolute flex ring-1"
        style={{
          ...box,
          backgroundColor: showOriginal ? "transparent" : undefined,
        }}
      >
        <Textarea
          wrap="off"
          disabled={session.pending}
          inline
          rows={1}
          fieldSizing="fixed"
          aria-label={t(added ? "text" : "editText")}
          ref={focusDraft}
          style={{
            height: h,
            padding: 0,
            margin: 0,
            color: showOriginal ? "transparent" : undefined,
            caretColor: "var(--foreground)",
            fontFamily: draftFontFamily(draft.original, draft.style),
            fontKerning: "none",
            letterSpacing: "normal",
            whiteSpace: added ? "pre-wrap" : "pre",
            lineHeight: added ? 1.2 : `${h}px`,
            fontSize: size,
            fontWeight: bold ? "bold" : "normal",
            fontStyle: italic ? "italic" : "normal",
          }}
          value={draft.text}
          onChange={(event) => {
            const text = event.currentTarget.value;
            updateDraft({
              ...draft,
              text: added ? text : text.replaceAll(/\r?\n/gu, " "),
            });
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (event.key === "Enter" && (!added || !event.shiftKey)) {
              event.preventDefault();
              apply();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              updateDraft(null);
            }
          }}
        />
      </div>
    );
  }
  if (tool === "editText") {
    return null;
  }

  const finish = (event: PointerEvent<HTMLDivElement>) => {
    if (!stroke || !event.currentTarget.hasPointerCapture(event.pointerId)) {
      return;
    }
    setStroke(null);
    const { x: u, y: v } = point(event);
    const [x, y] = stroke.bounds;
    const bounds: Bounds = [x, y, u, v];
    const rect = orderedBounds(bounds);
    const click = Math.hypot(u - x, v - y) < 4;
    if (stroke.image) {
      const { id, movable, replaceable } = stroke.image;
      if (click && replaceable) {
        openFilePicker({
          accept: imageAccept,
          onPick: ([file]) => run({ type: "replaceImage", id, file }),
        });
      }
      if (!click && movable) {
        run({
          type: "move",
          id,
          bounds: moved({ ...stroke, bounds }, width, height),
        });
      }
      return;
    }
    switch (tool) {
      case "images":
        return;
      case "image":
        openFilePicker({
          accept: imageAccept,
          onPick: ([file]) =>
            run({
              type: "image",
              file,
              id: createUuid(),
              bounds: click
                ? [x, y, Math.min(width, x + 144), Math.min(height, y + 96)]
                : rect,
            }),
        });
        return;
      case "text":
        updateDraft({
          original: null,
          angle: 0,
          style: { size, bold, italic },
          text: "",
          bounds: [
            rect[0],
            rect[1],
            click ? Math.min(width, x + 240) : rect[2],
            Math.min(
              height,
              Math.max(rect[3], rect[1] + size * (click ? 3.8 : 1.6)),
            ),
          ],
        });
        return;
      case "rectangle":
      case "ellipse":
      case "arrow":
      case "line":
      case "ink": {
        const endpoints = tool === "line" || tool === "arrow" ? bounds : rect;
        if (!click || (tool === "ink" && stroke.points.length > 4)) {
          run({
            type: "shape",
            kind: tool,
            points: tool === "ink" ? [...stroke.points, u, v] : endpoints,
          });
        }
      }
    }
  };

  const preview = stroke ? orderedBounds(moved(stroke, width, height)) : null;
  return (
    <div
      className="pointer-events-auto absolute inset-0 cursor-crosshair touch-none"
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) {
          return;
        }
        const { x, y } = point(event);
        const image =
          tool === "images" && inspection.type === "ready"
            ? inspection.preview.images.findLast((item) => {
                const [l, top, r, b] = item.bounds;
                return x >= l && x <= r && y >= top && y <= b;
              })
            : null;
        if (tool === "images" && !image) {
          return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        setStroke({
          bounds: [x, y, x, y],
          points: [x, y],
          image: image ?? null,
          resize:
            image?.movable === true &&
            Math.abs(x - image.bounds[2]) <= 10 &&
            Math.abs(y - image.bounds[3]) <= 10,
        });
      }}
      onPointerMove={(event) => {
        if (
          !stroke ||
          !event.currentTarget.hasPointerCapture(event.pointerId)
        ) {
          return;
        }
        const { x, y } = point(event);
        setStroke({
          ...stroke,
          bounds: [stroke.bounds[0], stroke.bounds[1], x, y],
          points: tool === "ink" ? [...stroke.points, x, y] : stroke.points,
        });
      }}
      onPointerUp={finish}
      onLostPointerCapture={() => setStroke(null)}
    >
      {tool === "images" &&
        inspection.type === "ready" &&
        inspection.preview.images.map((image) => (
          <div
            key={image.id}
            className="ring-primary hover:bg-primary/10 absolute cursor-move ring-1"
            style={placement(image.bounds)}
          >
            {image.movable && (
              <span className="bg-primary absolute end-0 bottom-0 size-2 cursor-nwse-resize" />
            )}
          </div>
        ))}
      {stroke && preview && (
        <svg
          className="text-primary pointer-events-none absolute inset-0 size-full"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          {tool === "ink" && <polyline points={stroke.points.join(" ")} />}
          {(tool === "line" || tool === "arrow") && (
            <line
              x1={stroke.bounds[0]}
              y1={stroke.bounds[1]}
              x2={stroke.bounds[2]}
              y2={stroke.bounds[3]}
            />
          )}
          {tool === "ellipse" && (
            <ellipse
              cx={(preview[0] + preview[2]) / 2}
              cy={(preview[1] + preview[3]) / 2}
              rx={(preview[2] - preview[0]) / 2}
              ry={(preview[3] - preview[1]) / 2}
            />
          )}
          {(tool === "rectangle" ||
            tool === "image" ||
            tool === "images" ||
            tool === "text") && (
            <rect
              x={preview[0]}
              y={preview[1]}
              width={preview[2] - preview[0]}
              height={preview[3] - preview[1]}
            />
          )}
        </svg>
      )}
    </div>
  );
};
