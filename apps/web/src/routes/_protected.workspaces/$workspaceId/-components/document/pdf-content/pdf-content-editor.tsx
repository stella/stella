import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import {
  ArrowRightIcon,
  ArrowRightLeftIcon,
  BoldIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleIcon,
  ImageIcon,
  ItalicIcon,
  MinusIcon,
  PencilIcon,
  PenLineIcon,
  PlusIcon,
  Redo2Icon,
  SaveIcon,
  SquareIcon,
  TypeIcon,
  Undo2Icon,
  XIcon,
} from "@stll/ui/icons";
import { NumberInput } from "@stll/ui/number-input";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";

import { PdfLoadingShell } from "@/components/pdf/pdf-viewer.pending";
import { useFormatter } from "@/i18n/formatting-context";

import { PDFContentCanvas } from "./pdf-content-canvas";
import { type ContentTool, PDFContentOverlay } from "./pdf-content-overlay";
import { draftChanged, usePDFContentSession } from "./use-pdf-content-session";

const MAX_FONT_POINTS = 96;
const tools = [
  ["editText", PenLineIcon],
  ["text", TypeIcon],
  ["image", ImageIcon],
  ["images", ArrowRightLeftIcon],
  ["rectangle", SquareIcon],
  ["ellipse", CircleIcon],
  ["line", MinusIcon],
  ["arrow", ArrowRightIcon],
  ["ink", PencilIcon],
] as const satisfies readonly (readonly [ContentTool, typeof PenLineIcon])[];

const isEditorShortcut = (
  event: KeyboardEvent,
  surface: HTMLElement | null,
  editing: boolean,
) =>
  !event.defaultPrevented &&
  event.target instanceof Element &&
  (event.target === document.body || surface?.contains(event.target)) &&
  (!(event.target instanceof HTMLInputElement) || editing) &&
  (event.metaKey || event.ctrlKey) &&
  !event.altKey &&
  !event.isComposing;

type PDFContentEditorProps = {
  bytes: Uint8Array;
  initialPage: number;
  onSave: (bytes: Uint8Array, page: number) => void;
  onClose: () => void;
  onDirtyChange: (dirty: boolean) => void;
  saving: boolean;
  saveBlockedReason: string | null;
};

export const PDFContentEditor = ({
  bytes,
  initialPage,
  onSave,
  onClose,
  onDirtyChange,
  saving,
  saveBlockedReason,
}: PDFContentEditorProps) => {
  const t = useTranslations();
  const label = useTranslations("workspaces.pdf.contentEditor");
  const format = useFormatter();
  const session = usePDFContentSession({ bytes, initialPage, onDirtyChange });
  const { draft, page, inspection, pending, run, dirty } = session;
  const [tool, setTool] = useState<ContentTool>("editText");
  const count = inspection.type === "ready" ? inspection.preview.count : page;
  const [zoom, setZoom] = useState(125);
  const [defaults, setDefaults] = useState({
    size: 12,
    bold: false,
    italic: false,
  });
  const style = draft?.style ?? defaults;
  const { size, bold, italic } = style;
  const formatText = (change: Partial<typeof defaults>) => {
    const next = { size, bold, italic, ...change };
    if (draft) {
      session.updateDraft({ ...draft, style: next });
    } else {
      setDefaults(next);
    }
  };
  const formatsText = tool === "text" || draft !== null;
  const busy = pending || saving || inspection.type !== "ready";
  const locked = busy || draft !== null;
  const saveLatest = useLatestCallback((output: Uint8Array) =>
    onSave(output, page),
  );
  const apply = (saveAfter = false) => {
    if (!draft || busy) {
      return;
    }
    const { bounds, text, original } = draft;
    if (!draftChanged(draft)) {
      session.updateDraft(null);
      if (saveAfter && dirty) {
        onSave(session.bytes, page);
      }
      return;
    }
    const after = saveAfter ? saveLatest : undefined;
    if (original === null) {
      run({ type: "text", text, bounds, size, bold, italic }, after);
    } else {
      run({ type: "replace", text, bounds, original, style }, after);
    }
  };
  const save = () => {
    if (!locked && dirty) {
      onSave(session.bytes, page);
    }
  };
  const surface = useRef<HTMLElement>(null);
  const shortcut = useLatestCallback((event: KeyboardEvent) => {
    if (!isEditorShortcut(event, surface.current, draft !== null)) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "s") {
      event.preventDefault();
      if (draft) {
        apply(true);
      } else {
        save();
      }
    } else if (!locked && (key === "z" || key === "y")) {
      event.preventDefault();
      session.step(event.shiftKey || key === "y" ? "redo" : "undo");
    } else if (!busy && formatsText && (key === "b" || key === "i")) {
      event.preventDefault();
      if (key === "b") {
        formatText({ bold: !bold });
      } else {
        formatText({ italic: !italic });
      }
    }
  });
  useMountEffect(() => {
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  });
  return (
    <section
      ref={surface}
      aria-label={label("edit")}
      className="flex h-full min-h-0 flex-col"
    >
      <div className="bg-background flex flex-wrap items-center gap-1 border-b px-2 py-1">
        <ToolbarIconAction
          density="toolbar"
          label={t("common.close")}
          icon={<XIcon />}
          disabled={saving || pending}
          onClick={onClose}
        />
        <ToolbarIconAction
          density="toolbar"
          label={t("common.undo")}
          icon={<Undo2Icon />}
          disabled={locked || !session.canUndo}
          onClick={() => session.step("undo")}
        />
        <ToolbarIconAction
          density="toolbar"
          label={t("folio.redo")}
          icon={<Redo2Icon />}
          disabled={locked || !session.canRedo}
          onClick={() => session.step("redo")}
        />
        <div className="flex flex-wrap items-center gap-0.5 border-s ps-1">
          {tools.map(([name, Icon]) => (
            <ToolbarIconAction
              key={name}
              density="toolbar"
              icon={<Icon />}
              label={label(name)}
              selected={name === tool}
              aria-pressed={name === tool}
              disabled={
                locked ||
                (name === "images" && !inspection.preview.images.length)
              }
              onClick={() => setTool(name)}
            />
          ))}
        </div>
        {formatsText && (
          <>
            <NumberInput
              size="sm"
              className="w-20"
              inputProps={{ "aria-label": t("folio.fontSize") }}
              min={6}
              max={MAX_FONT_POINTS}
              suffix="pt"
              value={size}
              disabled={busy}
              onValueChange={(value) => {
                if (value !== null) {
                  formatText({ size: value });
                }
              }}
            />
            <ToolbarIconAction
              density="toolbar"
              label={t("folio.bold")}
              icon={<BoldIcon />}
              aria-pressed={bold}
              selected={bold}
              disabled={busy}
              onClick={() => formatText({ bold: !bold })}
            />
            <ToolbarIconAction
              density="toolbar"
              label={t("folio.italic")}
              icon={<ItalicIcon />}
              aria-pressed={italic}
              selected={italic}
              disabled={busy}
              onClick={() => formatText({ italic: !italic })}
            />
          </>
        )}
        <div className="ms-auto flex items-center gap-1">
          {draft ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                disabledReason={t("common.loading")}
                onClick={() => session.updateDraft(null)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                disabledReason={t("common.loading")}
                onClick={() => apply()}
              >
                <CheckIcon />
                {t("common.done")}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              disabled={busy || !dirty || saveBlockedReason !== null}
              disabledReason={
                saveBlockedReason ??
                (busy ? t("common.loading") : t("common.noChangesToSave"))
              }
              onClick={save}
            >
              <SaveIcon />
              {t("workspaces.pdf.pageEditor.saveVersion")}
            </Button>
          )}
        </div>
      </div>
      {inspection.type === "blocked" || inspection.type === "failed" ? (
        <div
          className="m-auto flex flex-col items-center gap-2 text-sm"
          role="status"
        >
          {inspection.type === "blocked"
            ? t("workspaces.pdf.pageEditor.unsupportedDescription")
            : label("failed")}
          {inspection.type === "failed" && (
            <Button onClick={() => session.goTo(page)}>
              {t("common.retry")}
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1" inert={busy} aria-busy={busy}>
            {inspection.type === "ready" ? (
              <PDFContentCanvas preview={inspection.preview} zoom={zoom / 100}>
                <PDFContentOverlay
                  width={inspection.preview.width}
                  height={inspection.preview.height}
                  lines={inspection.preview.lines}
                  session={session}
                  tool={tool}
                  size={size}
                  bold={bold}
                  italic={italic}
                  apply={apply}
                />
              </PDFContentCanvas>
            ) : (
              <PdfLoadingShell />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1 border-t px-2 py-1 text-xs tabular-nums">
            <span className="text-muted-foreground me-auto" role="status">
              {busy ? t("common.loading") : label(tool)}
            </span>
            <ToolbarIconAction
              density="toolbar"
              label={t("workspaces.pdf.previousPage")}
              icon={<ChevronUpIcon />}
              disabled={locked || page <= 1}
              onClick={() => session.goTo(page - 1)}
            />
            <bdi>
              {format.number(page)} / {format.number(count)}
            </bdi>
            <ToolbarIconAction
              density="toolbar"
              label={t("workspaces.pdf.nextPage")}
              icon={<ChevronDownIcon />}
              disabled={locked || page >= count}
              onClick={() => session.goTo(page + 1)}
            />
            <ToolbarIconAction
              density="toolbar"
              label={t("common.zoomOut")}
              icon={<MinusIcon />}
              disabled={zoom <= 50}
              onClick={() => setZoom(zoom - 25)}
            />
            {format.number(zoom / 100, { style: "percent" })}
            <ToolbarIconAction
              density="toolbar"
              label={t("common.zoomIn")}
              icon={<PlusIcon />}
              disabled={zoom >= 300}
              onClick={() => setZoom(zoom + 25)}
            />
          </div>
        </>
      )}
    </section>
  );
};
