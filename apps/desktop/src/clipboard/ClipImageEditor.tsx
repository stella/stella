import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ColorPickerContent } from "@stll/ui/color-picker";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { useElementSize } from "@stll/ui/effects-dom";
import { formatFileSize } from "@stll/ui/file-size";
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
  DEFAULT_COLORS,
  drawCropVeil,
  drawMarkup,
  HIGHLIGHT_COLORS,
  isMarkupTool,
  MARK_COLORS,
  markColor,
  markTextFont,
  markTextSize,
  MARKUP_TOOLS,
  markupFrame,
  redoMarkup,
  stepFromDrag,
  undoMarkup,
} from "./clip-markup";
import type {
  MarkColor,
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
const CUSTOM_COLOR_POPUP = '[data-slot="color-picker-custom-popup"]';

/**
 * A drag in progress. What it draws already goes into the history after `base`,
 * so a save before the release keeps every mark on show.
 */
type Drag = {
  color: MarkColor;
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

type TextFocusProps = {
  paletteRef: React.RefObject<HTMLFieldSetElement | null>;
  textRef: React.RefObject<HTMLInputElement | null>;
};

type MarkupToolbarProps = TextFocusProps & {
  palette: typeof MARK_COLORS | typeof HIGHLIGHT_COLORS;
  lastValue: string | null;
  color: MarkColor;
  onColorChange: (color: MarkColor) => void;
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
  color,
  lastValue,
  palette,
  textRef,
  paletteRef,
  onColorChange,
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
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1">
      <ToggleGroup<MarkupTool>
        appearance="strip"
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
              size={value === "redact" ? "sm" : "icon-sm"}
              key={value}
              value={value}
            >
              <Icon
                aria-hidden="true"
                className={cn("size-4", value === "redact" && "fill-current")}
              />
              {/* A filled square alone does not say what it does. */}
              {value === "redact" ? labels[value] : null}
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>
      <fieldset
        aria-label={t("markupColor")}
        className={cn(
          "shrink-0 max-[880px]:ms-auto",
          (tool === "crop" || tool === "redact") && "invisible",
        )}
        disabled={toolbarDisabled}
        ref={paletteRef}
      >
        <ColorPickerContent
          key={phase}
          presentation="inline"
          size="sm"
          custom={{
            lastValue,
            finalFocus: textRef,
            area: t("colorArea"),
            areaValue: ({ brightness, saturation }) =>
              t("colorAreaValue", { brightness, saturation }),
            customHex: t("customHexColor"),
            hue: t("hue"),
            more: t("customColor"),
          }}
          presets={palette.map(({ label, color: preset }) => ({
            label: t(label),
            value: preset.slice(1).toUpperCase(),
          }))}
          value={color.slice(1).toUpperCase()}
          onSelect={(value) => onColorChange(markColor(`#${value}`))}
        />
      </fieldset>
      <div className="ms-auto flex items-center gap-2 max-[880px]:basis-full max-[880px]:justify-between">
        <div className="text-muted-foreground flex items-center gap-2 text-xs whitespace-nowrap tabular-nums">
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
                  size: formatFileSize(item.byteSize, formatter),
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
            <DirectionalIcon
              icon={Undo2Icon}
              aria-hidden="true"
              className="size-4"
            />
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
            <DirectionalIcon
              icon={Redo2Icon}
              aria-hidden="true"
              className="size-4"
            />
          </Button>
        </div>
      </div>
    </div>
  );
};

type MarkupTextFieldProps = TextFocusProps & {
  color: MarkColor;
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
  paletteRef,
  textRef,
  color,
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
  // The field and the portalled picker edit one draft. WebKit can blur
  // both before focus returns to the text, so finish on the next target.
  const finishOutside = useLatestCallback(({ target }: Event) => {
    if (
      target instanceof Element &&
      target !== textRef.current &&
      !document.querySelector(CUSTOM_COLOR_POPUP) &&
      !paletteRef.current?.contains(target) &&
      !target.closest("[data-base-ui-focus-guard]")
    ) {
      onDone();
    }
  });
  useMountEffect(() => {
    // Keep the text caret when the mouse picks a preset. WebKit otherwise
    // moves focus out of the editor before the swatch receives its click.
    const keepCaret = (event: MouseEvent) => {
      if (
        event.target instanceof Node &&
        paletteRef.current?.contains(event.target)
      ) {
        event.preventDefault();
      }
    };
    document.addEventListener("mousedown", keepCaret);
    document.addEventListener("focusin", finishOutside);
    document.addEventListener("pointerdown", finishOutside);
    return () => {
      document.removeEventListener("mousedown", keepCaret);
      document.removeEventListener("focusin", finishOutside);
      document.removeEventListener("pointerdown", finishOutside);
    };
  });

  return (
    <div
      className="absolute flex -translate-y-1/2"
      style={{
        color,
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
        ref={textRef}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === "Tab" && event.shiftKey) {
            event.preventDefault();
            paletteRef.current?.querySelector("button")?.focus();
          } else if (event.key === "Escape") {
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

const useMarkupColors = (tool: MarkupTool) => {
  const [colors, setColors] = useState(DEFAULT_COLORS);
  const [custom, setCustom] = useState<{
    ink: string | null;
    highlight: string | null;
  }>({ ink: null, highlight: null });
  const channel = tool === "highlight" ? "highlight" : "ink";
  const palette = channel === "highlight" ? HIGHLIGHT_COLORS : MARK_COLORS;
  const select = (next: MarkColor) => {
    setColors({ ...colors, [channel]: next });
    if (!palette.some(({ color }) => color === next)) {
      setCustom({ ...custom, [channel]: next.slice(1).toUpperCase() });
    }
  };
  return {
    palette,
    color: colors[channel],
    ink: colors.ink,
    lastValue: custom[channel],
    select,
  };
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
  const { color, ink, lastValue, palette, select } = useMarkupColors(tool);
  const paletteRef = useRef<HTMLFieldSetElement>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [typing, setTyping] = useState<Typing | null>(null);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageSize = useElementSize(stage);

  const updateText = ({ at, base, text }: Typing, textColor: MarkColor) => {
    setTyping({ at, base, text });
    onChange(
      text.trim() === ""
        ? base
        : addMarkupStep(base, {
            type: "text",
            at,
            color: textColor,
            text,
          }),
    );
  };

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
  const shown = frame ?? item;
  const displayScale =
    stageSize === null
      ? 0
      : Math.min(
          stageSize.width / shown.width,
          stageSize.height / shown.height,
          1,
        );
  const dragStep = ({ color: dragColor, points, tool: dragTool }: Drag) =>
    frame === null || displayScale === 0 || dragTool === "text"
      ? null
      : stepFromDrag({
          color: dragColor,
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
    setTyping(null);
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
        color={color}
        palette={palette}
        lastValue={lastValue}
        textRef={textRef}
        paletteRef={paletteRef}
        onColorChange={(next) => {
          if (disabled) {
            return;
          }
          select(next);
          if (typing !== null) {
            updateText(typing, next);
          }
        }}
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
        shown={shown}
        tool={tool}
      />
      <div className="relative min-h-40 flex-1">
        {/* Out of the flow, with one cell of its own size: whatever it holds
            fits the space it has instead of running over the row below. */}
        <div
          className="absolute inset-0 grid grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] place-items-center"
          ref={setStage}
        >
          {frame === null ? (
            <ClipboardImagePreview
              className="outline-foreground/25"
              alt={item.name ?? t("image")}
              id={item.id}
              maxSize={{
                width: shown.width * displayScale,
                height: shown.height * displayScale,
              }}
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
                className="outline-foreground/25 size-full cursor-crosshair touch-none outline"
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
                      color,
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
                      color: drag.color,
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
                  color={ink}
                  paletteRef={paletteRef}
                  textRef={textRef}
                  disabled={disabled}
                  fontSize={markTextSize(item) * displayScale}
                  left={(typing.at.x - frame.x) * displayScale}
                  onCancel={() => {
                    onChange(typing.base);
                    setTyping(null);
                  }}
                  onChange={(text) => {
                    updateText({ ...typing, text }, ink);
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
