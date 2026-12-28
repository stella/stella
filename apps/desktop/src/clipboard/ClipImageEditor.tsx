import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { useElementSize } from "@stll/ui/effects-dom";
import {
  CropIcon,
  HighlighterIcon,
  MoveUpRightIcon,
  PencilIcon,
  Redo2Icon,
  SquareIcon,
  TypeIcon,
  Undo2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import {
  addMarkupStep,
  drawCropVeil,
  drawMarkup,
  isMarkupTool,
  MARK_COLOR,
  markTextFont,
  markTextSize,
  MARKUP_TOOLS,
  markupFrame,
  redoMarkup,
  stepFromDrag,
  undoMarkup,
} from "./clip-markup";
import type {
  MarkupHistory,
  MarkupPoint,
  MarkupRect,
  MarkupTool,
} from "./clip-markup";
import { hasClipboardPrimaryModifier } from "./clipboard-logic";
import type { ClipboardItem } from "./clipboard-types";
import { ClipboardImagePreview } from "./ClipboardImagePreview";
import {
  CAN_READ_IMAGE_TEXT,
  ImageTextButton,
  ImageTextMessage,
  useImageTextCopy,
} from "./ClipImageText";

const TOOL_ICONS = {
  arrow: MoveUpRightIcon,
  box: SquareIcon,
  crop: CropIcon,
  draw: PencilIcon,
  highlight: HighlighterIcon,
  redact: SquareIcon,
  text: TypeIcon,
} as const satisfies Record<MarkupTool, typeof CropIcon>;

/** On-screen pixels a drag must cover, so a stray click draws nothing. */
const MINIMUM_DRAG_PX = 4;

/**
 * A drag in progress. What it draws already goes into the history after `base`,
 * so a save before the release keeps every mark on show.
 */
type Drag = {
  base: MarkupHistory;
  pointerId: number;
  points: readonly [MarkupPoint, ...MarkupPoint[]];
  tool: MarkupTool;
};

/**
 * Text being typed. Each keystroke already goes into the history after `base`,
 * so saving mid-word keeps it, and Escape goes back to `base`.
 */
type Typing = { at: MarkupPoint; base: MarkupHistory; text: string };

type ClipImageEditorProps = {
  disabled: boolean;
  history: MarkupHistory;
  item: Extract<ClipboardItem, { type: "image" }>;
  onChange: (history: MarkupHistory) => void;
  /** The full-size image, once it is ready to be marked up and saved. */
  onReady: (image: ImageBitmap) => void;
};

const loadClipImage = async (id: string) => {
  const bytes = await invoke<ArrayBuffer>("clipboard_get_image", { id });
  return await createImageBitmap(new Blob([bytes], { type: "image/png" }));
};

type MarkupPointerEvent = React.PointerEvent<HTMLCanvasElement>;

type MarkupToolbarProps = {
  copyText: React.ReactNode;
  history: MarkupHistory;
  item: Extract<ClipboardItem, { type: "image" }>;
  onChange: (history: MarkupHistory) => void;
  onToolChange: (tool: MarkupTool) => void;
  phase: "loading" | "ready" | "saving";
  /** The size on show, which a crop shrinks. */
  shown: { height: number; width: number };
  tool: MarkupTool;
};

const MarkupToolbar = ({
  copyText,
  history,
  item,
  onChange,
  onToolChange,
  phase,
  shown,
  tool,
}: MarkupToolbarProps) => {
  const t = useTranslations("clipboard");
  const tAction = useTranslations("shortcut.action");
  const formatter = useFormatter();
  const labels = {
    arrow: t("markupArrow"),
    box: t("markupBox"),
    crop: t("markupCrop"),
    draw: t("markupDraw"),
    highlight: t("markupHighlight"),
    redact: t("markupRedact"),
    text: t("markupText"),
  } as const satisfies Record<MarkupTool, string>;
  const toolbarDisabled = phase !== "ready";
  const savingReason = phase === "saving" ? t("savingChanges") : undefined;

  return (
    <div className="@container flex shrink-0 items-center gap-2">
      <ToggleGroup<MarkupTool>
        aria-label={t("markupTools")}
        disabled={toolbarDisabled}
        onValueChange={([next]) => {
          // One tool is always on.
          if (isMarkupTool(next)) {
            onToolChange(next);
          }
        }}
        size="sm"
        value={[tool]}
      >
        {MARKUP_TOOLS.map((value) => {
          const Icon = TOOL_ICONS[value];
          return (
            <ToggleGroupItem
              aria-label={labels[value]}
              key={value}
              value={value}
            >
              <Icon
                aria-hidden="true"
                className={cn("size-4", value === "redact" && "fill-current")}
              />
              {/* A filled square alone does not say what it does. */}
              <span
                className={
                  value === "redact" ? undefined : "hidden @3xl:inline"
                }
              >
                {labels[value]}
              </span>
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>
      <div className="text-muted-foreground ms-auto flex items-center gap-2 text-xs whitespace-nowrap tabular-nums">
        <bdi>
          {t("imageDimensions", {
            height: formatter.number(shown.height),
            width: formatter.number(shown.width),
          })}
        </bdi>
        {history.steps.length === 0 ? (
          <>
            <span aria-hidden="true">·</span>
            <bdi>
              {t("imageSize", {
                size: formatter.number(item.byteSize, {
                  style: "unit",
                  unit: "byte",
                  unitDisplay: "short",
                }),
              })}
            </bdi>
          </>
        ) : null}
      </div>
      <div className="flex items-center gap-1">
        {copyText}
        <Button
          aria-label={tAction("undo")}
          disabled={toolbarDisabled || history.steps.length === 0}
          disabledReason={savingReason ?? t("nothingToUndo")}
          onClick={() => onChange(undoMarkup(history))}
          size="icon-sm"
          title={tAction("undo")}
          type="button"
          variant="ghost"
        >
          <Undo2Icon aria-hidden="true" className="size-4" />
        </Button>
        <Button
          aria-label={tAction("redo")}
          disabled={toolbarDisabled || history.undone.length === 0}
          disabledReason={savingReason ?? t("nothingToRedo")}
          onClick={() => onChange(redoMarkup(history))}
          size="icon-sm"
          title={tAction("redo")}
          type="button"
          variant="ghost"
        >
          <Redo2Icon aria-hidden="true" className="size-4" />
        </Button>
      </div>
    </div>
  );
};

type MarkupTextFieldProps = {
  disabled: boolean;
  fontSize: number;
  left: number;
  onCancel: () => void;
  onChange: (text: string) => void;
  onDone: () => void;
  top: number;
  value: string;
};

/** Text typed in place, at the size and colour it is saved with. */
const MarkupTextField = ({
  disabled,
  fontSize,
  left,
  onCancel,
  onChange,
  onDone,
  top,
  value,
}: MarkupTextFieldProps) => {
  const t = useTranslations("clipboard");
  return (
    <div
      className="absolute flex -translate-y-1/2"
      style={{
        color: MARK_COLOR,
        font: markTextFont(fontSize),
        left,
        maxWidth: `calc(100% - ${left}px)`,
        top,
        // Room for the text and the next few letters, not the whole picture.
        width: `${value.length + 4}ch`,
      }}
    >
      <Input
        aria-label={t("markupText")}
        autoFocus
        disabled={disabled}
        inline
        onBlur={onDone}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === "Escape") {
            // Only the text goes; the window stays open.
            event.stopPropagation();
            onCancel();
          } else if (
            event.key === "Enter" &&
            !event.metaKey &&
            !event.ctrlKey
          ) {
            event.preventDefault();
            onDone();
          }
        }}
        // The saved text starts where the click was, in either direction.
        style={{ textAlign: "left" }}
        value={value}
      />
    </div>
  );
};

export const ClipImageEditor = ({
  disabled,
  history,
  item,
  onChange,
  onReady,
}: ClipImageEditorProps) => {
  const t = useTranslations("clipboard");
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [tool, setTool] = useState<MarkupTool>("arrow");
  const [drag, setDrag] = useState<Drag | null>(null);
  const [typing, setTyping] = useState<Typing | null>(null);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageSize = useElementSize(stage);

  const ready = useLatestCallback(onReady);
  useExternalSyncEffect(() => {
    let disposed = false;
    let loaded: ImageBitmap | null = null;
    loadClipImage(item.id)
      .then((bitmap) => {
        if (disposed) {
          bitmap.close();
          return undefined;
        }
        loaded = bitmap;
        setImage(bitmap);
        ready(bitmap);
        return undefined;
      })
      .catch((error: unknown) => {
        // The preview stays up, so the clip can still be named and filed.
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorRead,
          window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
        });
      });
    return () => {
      disposed = true;
      // A decoded capture can hold over 100 MB, and this window stays alive.
      loaded?.close();
    };
  }, [item.id, ready]);

  // The canvas and the field draw what is still in progress themselves.
  const settled = drag?.base ?? typing?.base ?? history;
  const { steps } = settled;
  const frame = image === null ? null : markupFrame(settled, image);
  // A small snippet keeps its own size rather than blurring up to the window.
  const displayScale =
    frame === null || stageSize === null
      ? 0
      : Math.min(
          stageSize.width / frame.width,
          stageSize.height / frame.height,
          1,
        );
  const dragStep = ({ points, tool: dragTool }: Drag) =>
    frame === null || displayScale === 0 || dragTool === "text"
      ? null
      : stepFromDrag({
          frame,
          minimum: MINIMUM_DRAG_PX / displayScale,
          points,
          tool: dragTool,
        });
  const draft = drag === null ? null : dragStep(drag);

  useExternalSyncEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context || !image || !frame || displayScale === 0) {
      return;
    }
    const scale = displayScale * globalThis.devicePixelRatio;
    canvas.width = Math.max(1, Math.round(frame.width * scale));
    canvas.height = Math.max(1, Math.round(frame.height * scale));
    drawMarkup({
      context,
      image,
      scale,
      size: image,
      // The crop being drawn is only previewed, not applied yet.
      steps:
        draft === null || draft.type === "crop" ? steps : [...steps, draft],
    });
    if (draft?.type === "crop") {
      drawCropVeil(context, frame, draft.rect);
    }
  }, [displayScale, draft, frame, image, steps]);

  const handleKeyDown = useLatestCallback((event: KeyboardEvent) => {
    // The name field keeps its own undo.
    if (
      disabled ||
      drag !== null ||
      event.target instanceof HTMLInputElement ||
      event.key.toLowerCase() !== "z" ||
      !hasClipboardPrimaryModifier({
        altGraphKey: event.getModifierState("AltGraph"),
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      })
    ) {
      return;
    }
    event.preventDefault();
    onChange(event.shiftKey ? redoMarkup(history) : undoMarkup(history));
  });
  useMountEffect(() => {
    globalThis.addEventListener("keydown", handleKeyDown);
    return () => globalThis.removeEventListener("keydown", handleKeyDown);
  });

  const imagePoint = (
    event: MarkupPointerEvent,
    { x, y }: MarkupRect,
  ): MarkupPoint => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: x + (event.clientX - bounds.left) / displayScale,
      y: y + (event.clientY - bounds.top) / displayScale,
    };
  };

  const loadedPhase = image === null ? "loading" : "ready";
  const phase = disabled ? "saving" : loadedPhase;
  const imageText = useImageTextCopy(history);

  return (
    <>
      <MarkupToolbar
        copyText={
          CAN_READ_IMAGE_TEXT ? (
            <ImageTextButton
              disabled={phase !== "ready"}
              disabledReason={disabled ? t("savingChanges") : undefined}
              onClick={() => {
                if (image !== null) {
                  imageText.copy(image);
                }
              }}
              state={imageText.state}
            />
          ) : null
        }
        history={history}
        item={item}
        onChange={onChange}
        onToolChange={setTool}
        phase={phase}
        shown={frame ?? item}
        tool={tool}
      />
      <div className="bg-muted/60 ring-border relative min-h-56 flex-1 rounded-3xl p-4 ring-1 ring-inset">
        {/* Out of the flow, with one cell of its own size: whatever it holds
            fits the space it has instead of running over the row below. */}
        <div
          className="absolute inset-4 grid grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] place-items-center"
          ref={setStage}
        >
          {frame === null ? (
            <ClipboardImagePreview
              alt={item.name ?? t("image")}
              id={item.id}
              maxSize={item}
              showRetry
              surface="editor"
            />
          ) : (
            <div
              className="relative"
              style={{
                height: frame.height * displayScale,
                width: frame.width * displayScale,
              }}
            >
              <canvas
                aria-label={item.name ?? t("image")}
                className="size-full cursor-crosshair touch-none shadow-sm outline outline-black/6"
                onPointerCancel={() => {
                  if (drag !== null && !disabled) {
                    onChange(drag.base);
                  }
                  setDrag(null);
                }}
                onPointerDown={containedEventHandler(
                  (event: MarkupPointerEvent) => {
                    // While text is open, a press outside only finishes it.
                    if (disabled || event.button !== 0 || typing !== null) {
                      return;
                    }
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setDrag({
                      base: history,
                      pointerId: event.pointerId,
                      points: [imagePoint(event, frame)],
                      tool,
                    });
                  },
                )}
                onPointerMove={containedEventHandler(
                  (event: MarkupPointerEvent) => {
                    if (disabled || drag?.pointerId !== event.pointerId) {
                      return;
                    }
                    const next: Drag = {
                      base: drag.base,
                      pointerId: drag.pointerId,
                      points: [...drag.points, imagePoint(event, frame)],
                      tool: drag.tool,
                    };
                    const step = dragStep(next);
                    setDrag(next);
                    onChange(
                      step === null
                        ? next.base
                        : addMarkupStep(next.base, step),
                    );
                  },
                )}
                onPointerUp={containedEventHandler(
                  (event: MarkupPointerEvent) => {
                    if (drag?.pointerId !== event.pointerId) {
                      return;
                    }
                    setDrag(null);
                    if (drag.tool === "text" && !disabled) {
                      setTyping({
                        at: drag.points[0],
                        base: drag.base,
                        text: "",
                      });
                    }
                  },
                )}
                ref={canvasRef}
                role="img"
              />
              {typing === null ? null : (
                <MarkupTextField
                  disabled={disabled}
                  fontSize={markTextSize(item) * displayScale}
                  left={(typing.at.x - frame.x) * displayScale}
                  onCancel={() => {
                    onChange(typing.base);
                    setTyping(null);
                  }}
                  onChange={(text) => {
                    setTyping({ at: typing.at, base: typing.base, text });
                    onChange(
                      text.trim() === ""
                        ? typing.base
                        : addMarkupStep(typing.base, {
                            type: "text",
                            at: typing.at,
                            text,
                          }),
                    );
                  }}
                  onDone={() => setTyping(null)}
                  top={(typing.at.y - frame.y) * displayScale}
                  value={typing.text}
                />
              )}
            </div>
          )}
        </div>
        <ImageTextMessage state={imageText.state} />
      </div>
    </>
  );
};
