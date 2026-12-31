import { type PointerEvent, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { Textarea } from "@stll/ui/textarea";

import type {
  Bounds,
  PlacedImage,
  Shape,
} from "@/lib/pdf/page-editor/content-edit";
import type { ViewerLine } from "@/lib/pdf/viewer-protocol";
import { createUuid } from "@/lib/uuid";

import { lineBounds, orderedBounds } from "./pdf-content-history";
import type { usePDFContentSession } from "./use-pdf-content-session";

export type ContentTool = "editText" | "text" | "image" | "images" | Shape;
type OverlayProps = {
  width: number;
  height: number;
  lines: ViewerLine[];
  tool: ContentTool;
  session: ReturnType<typeof usePDFContentSession>;
  size: number;
  bold: boolean;
  italic: boolean;
  apply: () => void;
};
type Stroke = { bounds: Bounds; points: number[]; image: PlacedImage | null };
const placement = ([left, top, right, bottom]: Bounds) => ({
  left,
  top,
  width: right - left,
  height: bottom - top,
});
const focusDraft = (node: HTMLTextAreaElement | null) => {
  node?.focus();
};
const imageAccept = "image/png,image/jpeg";

const moved = (
  { bounds: [x, y, u, w], image }: Stroke,
  width: number,
  height: number,
): Bounds => {
  if (!image) {
    return [x, y, u, w];
  }
  const [left, top, right, bottom] = image.bounds;
  const dx = Math.max(-left, Math.min(width - right, u - x));
  const dy = Math.max(-top, Math.min(height - bottom, w - y));
  return [left + dx, top + dy, right + dx, bottom + dy];
};

export const PDFContentOverlay = ({
  width,
  height,
  lines,
  tool,
  session,
  size,
  bold,
  italic,
  apply,
}: OverlayProps) => {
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
    return (
      <div className="bg-background ring-primary absolute ring-1" style={box}>
        <Textarea
          inline
          rows={1}
          fieldSizing="fixed"
          aria-label={t(added ? "text" : "editText")}
          ref={focusDraft}
          style={{
            height: h,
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
    return lines.map((line) => {
      if (
        !line.text.trim() ||
        Math.abs(Math.sin(2 * line.angle)) > 0.01 ||
        line.width <= 0 ||
        line.height <= 0
      ) {
        return null;
      }
      const bounds = lineBounds(line);
      return (
        <Button
          variant="plain"
          key={JSON.stringify([bounds, line.text])}
          className="absolute"
          style={placement(bounds)}
          aria-label={line.text}
          onClick={() =>
            run({
              type: "read",
              bounds,
              expected: line.text,
              angle: line.angle,
            })
          }
        >
          <span
            aria-hidden="true"
            className="hover:bg-primary/10 hover:ring-primary absolute inset-0 cursor-text hover:ring-1"
          />
        </Button>
      );
    });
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
      className="absolute inset-0 cursor-crosshair touch-none"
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
          />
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
