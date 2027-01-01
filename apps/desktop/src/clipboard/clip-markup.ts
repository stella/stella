import { panic } from "better-result";

/** Everything is in the stored image's own pixels, whatever the window shows. */
export type MarkupPoint = { x: number; y: number };
export type MarkupRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};
type ImageSize = { width: number; height: number };

export const MARKUP_TOOLS = [
  "crop",
  "arrow",
  "box",
  "draw",
  "text",
  "highlight",
  "redact",
] as const;
export type MarkupTool = (typeof MARKUP_TOOLS)[number];

export const isMarkupTool = (value: unknown): value is MarkupTool =>
  MARKUP_TOOLS.some((tool) => tool === value);

// These pixels belong to the saved picture and stay fixed across themes.
export type MarkColor = string & { readonly __brand: "MarkColor" };

const isMarkColor = (value: string): value is MarkColor =>
  /^#[\da-f]{6}$/u.test(value);

export const markColor = (value: string) => {
  const hex = value.toLowerCase();
  return isMarkColor(hex) ? hex : panic("Invalid picture ink");
};

const RED = markColor("#e5484d");
const YELLOW = markColor("#ffe45c");
export const MARK_COLORS = [
  { label: "markupRed", color: RED },
  { label: "markupBlue", color: markColor("#398bd0") },
  { label: "markupYellow", color: YELLOW },
  { label: "markupBlack", color: markColor("#000000") },
  { label: "markupWhite", color: markColor("#ffffff") },
] as const;
export const HIGHLIGHT_COLORS = [
  { label: "markupYellow", color: YELLOW },
  { label: "markupLightBlue", color: markColor("#a9d8fb") },
  { label: "markupPink", color: markColor("#f9becf") },
] as const;
export const DEFAULT_COLORS = { ink: RED, highlight: YELLOW };

export type Mark =
  | { type: "redact"; rect: MarkupRect }
  | ({ color: MarkColor } & (
      | { type: "arrow"; from: MarkupPoint; to: MarkupPoint }
      | { type: "draw"; points: readonly MarkupPoint[] }
      | { type: "text"; at: MarkupPoint; text: string }
      | { type: "box" | "highlight"; rect: MarkupRect }
    ));

export type MarkupStep = { type: "crop"; rect: MarkupRect } | Mark;

/** The steps in the order they were made; undone ones wait in `undone`. */
export type MarkupHistory = {
  steps: readonly MarkupStep[];
  undone: readonly MarkupStep[];
};

export const EMPTY_MARKUP: MarkupHistory = { steps: [], undone: [] };

export const addMarkupStep = (
  { steps }: MarkupHistory,
  step: MarkupStep,
): MarkupHistory => ({ steps: [...steps, step], undone: [] });

export const undoMarkup = (history: MarkupHistory): MarkupHistory => {
  const last = history.steps.at(-1);
  return last === undefined
    ? history
    : {
        steps: history.steps.slice(0, -1),
        undone: [...history.undone, last],
      };
};

export const redoMarkup = (history: MarkupHistory): MarkupHistory => {
  const next = history.undone.at(-1);
  return next === undefined
    ? history
    : { steps: [...history.steps, next], undone: history.undone.slice(0, -1) };
};

/** The part of the image on show: the latest crop, or all of it. */
export const markupFrame = (
  { steps }: Pick<MarkupHistory, "steps">,
  { height, width }: ImageSize,
): MarkupRect => {
  const crop = steps.findLast((step) => step.type === "crop");
  return crop?.type === "crop" ? crop.rect : { x: 0, y: 0, width, height };
};

const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), high);

const clampToFrame = (
  { x, y }: MarkupPoint,
  frame: MarkupRect,
): MarkupPoint => ({
  x: clamp(x, frame.x, frame.x + frame.width),
  y: clamp(y, frame.y, frame.y + frame.height),
});

type StepFromDragOptions = {
  color: MarkColor;
  /** Text is typed, not dragged. */
  tool: Exclude<MarkupTool, "text">;
  /** Where the pointer went, from press to now. */
  points: readonly [MarkupPoint, ...MarkupPoint[]];
  frame: MarkupRect;
  /** A shorter drag is a click, and leaves nothing behind. */
  minimum: number;
};

/** What a drag draws, kept inside the frame; null while it is too small. */
export const stepFromDrag = ({
  color,
  frame,
  minimum,
  points,
  tool,
}: StepFromDragOptions): MarkupStep | null => {
  const from = clampToFrame(points[0], frame);
  const to = clampToFrame(points.at(-1) ?? points[0], frame);
  if (tool === "draw") {
    const line = points.map((point) => clampToFrame(point, frame));
    // A loop ends where it began, so any far point makes it a line.
    return line.some(
      ({ x, y }) => Math.hypot(x - from.x, y - from.y) >= minimum,
    )
      ? { type: "draw", color, points: line }
      : null;
  }
  if (tool === "arrow") {
    return Math.hypot(to.x - from.x, to.y - from.y) < minimum
      ? null
      : { type: "arrow", color, from, to };
  }
  // Whole pixels, outwards: a redacted edge must not blend with what it covers.
  const x = Math.floor(Math.min(from.x, to.x));
  const y = Math.floor(Math.min(from.y, to.y));
  const rect = {
    x,
    y,
    width: Math.ceil(Math.max(from.x, to.x)) - x,
    height: Math.ceil(Math.max(from.y, to.y)) - y,
  };
  if (rect.width < minimum || rect.height < minimum) {
    return null;
  }
  if (tool === "crop" || tool === "redact") {
    return { type: tool, rect };
  }
  return { type: tool, rect, color };
};

const REDACT_COLOR = "#111111";

/** Lines keep one visual weight on a small snippet and a full-screen capture. */
const markLineWidth = ({ height, width }: ImageSize) =>
  clamp(Math.max(width, height) / 240, 2, 24);

/** Text height in image pixels, readable beside the lines it goes with. */
export const markTextSize = (size: ImageSize) =>
  Math.max(16, markLineWidth(size) * 6);

export const markTextFont = (pixels: number) =>
  `600 ${pixels}px system-ui, sans-serif`;

const STARTS_RTL = /^\P{L}*[\p{Script=Arabic}\p{Script=Hebrew}]/u;

/** A curve through the midpoints, so a quick stroke has no corners. */
const drawLine = (
  context: CanvasRenderingContext2D,
  points: readonly MarkupPoint[],
  lineWidth: number,
) => {
  context.lineCap = "round";
  context.lineJoin = "round";
  context.lineWidth = lineWidth;
  context.beginPath();
  for (const [index, point] of points.entries()) {
    const next = points.at(index + 1);
    if (index === 0) {
      context.moveTo(point.x, point.y);
    } else if (next === undefined) {
      context.lineTo(point.x, point.y);
    } else {
      context.quadraticCurveTo(
        point.x,
        point.y,
        (point.x + next.x) / 2,
        (point.y + next.y) / 2,
      );
    }
  }
  context.stroke();
};

const drawArrow = (
  context: CanvasRenderingContext2D,
  { from, to }: Extract<Mark, { type: "arrow" }>,
  lineWidth: number,
) => {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = Math.min(lineWidth * 5, length);
  context.save();
  context.translate(to.x, to.y);
  context.rotate(angle);
  context.lineCap = "round";
  context.lineWidth = lineWidth;
  context.beginPath();
  context.moveTo(-length, 0);
  context.lineTo(-head * 0.8, 0);
  context.stroke();
  context.beginPath();
  context.moveTo(0, 0);
  context.lineTo(-head, -head * 0.5);
  context.lineTo(-head, head * 0.5);
  context.closePath();
  context.fill();
  context.restore();
};

const drawMark = (
  context: CanvasRenderingContext2D,
  mark: Mark,
  size: ImageSize,
) => {
  const lineWidth = markLineWidth(size);
  if (mark.type !== "redact") {
    context.fillStyle = mark.color;
    context.strokeStyle = mark.color;
  }
  switch (mark.type) {
    case "arrow":
      drawArrow(context, mark, lineWidth);
      return;
    case "draw":
      drawLine(context, mark.points, lineWidth);
      return;
    case "text":
      context.direction = STARTS_RTL.test(mark.text) ? "rtl" : "ltr";
      context.font = markTextFont(markTextSize(size));
      context.textAlign = "left";
      context.textBaseline = "middle";
      context.fillText(mark.text, mark.at.x, mark.at.y);
      return;
    case "box": {
      const { height, width, x, y } = mark.rect;
      context.lineJoin = "round";
      context.lineWidth = lineWidth;
      context.strokeRect(x, y, width, height);
      return;
    }
    case "highlight": {
      const { height, width, x, y } = mark.rect;
      context.save();
      // Multiply tints the paper and leaves dark text as dark as it was.
      context.globalCompositeOperation = "multiply";
      context.fillRect(x, y, width, height);
      context.restore();
      return;
    }
    case "redact": {
      const { height, width, x, y } = mark.rect;
      context.fillStyle = REDACT_COLOR;
      context.fillRect(x, y, width, height);
      return;
    }
    default:
      mark satisfies never;
      panic(`Unhandled mark: ${JSON.stringify(mark)}`);
  }
};

type DrawMarkupOptions = {
  context: CanvasRenderingContext2D;
  image: CanvasImageSource;
  size: ImageSize;
  steps: readonly MarkupStep[];
  /** Canvas pixels per image pixel. */
  scale: number;
};

/** One painter for the window and the saved clip, so they cannot differ. */
export const drawMarkup = ({
  context,
  image,
  scale,
  size,
  steps,
}: DrawMarkupOptions) => {
  const frame = markupFrame({ steps }, size);
  context.setTransform(scale, 0, 0, scale, -frame.x * scale, -frame.y * scale);
  context.clearRect(frame.x, frame.y, frame.width, frame.height);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0);
  // Redactions go last: no later mark may tint or line what they cover.
  const marks = steps.filter((step) => step.type !== "crop");
  for (const mark of marks) {
    if (mark.type !== "redact") {
      drawMark(context, mark, size);
    }
  }
  for (const mark of marks) {
    if (mark.type === "redact") {
      drawMark(context, mark, size);
    }
  }
};

/** Dims what the crop being drawn would cut away. */
export const drawCropVeil = (
  context: CanvasRenderingContext2D,
  frame: MarkupRect,
  { height, width, x, y }: MarkupRect,
) => {
  context.save();
  context.globalAlpha = 0.5;
  context.fillStyle = REDACT_COLOR;
  context.beginPath();
  context.rect(frame.x, frame.y, frame.width, frame.height);
  context.rect(x, y, width, height);
  context.fill("evenodd");
  context.restore();
};

/** The marked-up image as PNG bytes, at the stored image's own resolution. */
export const exportMarkup = async (
  options: Pick<DrawMarkupOptions, "image" | "size" | "steps">,
): Promise<ArrayBuffer> => {
  const frame = markupFrame(options, options.size);
  const canvas = document.createElement("canvas");
  canvas.width = frame.width;
  canvas.height = frame.height;
  const context = canvas.getContext("2d");
  if (context === null) {
    return panic("A canvas without a 2D context cannot export the clip");
  }
  drawMarkup({ ...options, context, scale: 1 });
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, "image/png");
  });
  return blob === null
    ? panic("The marked-up clip could not be encoded")
    : await blob.arrayBuffer();
};
