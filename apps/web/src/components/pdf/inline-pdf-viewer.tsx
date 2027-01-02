import {
  type ReactNode,
  type Ref,
  useDeferredValue,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import {
  ArrowRightIcon,
  ArrowRightLeftIcon,
  BoldIcon,
  CheckIcon,
  CircleIcon,
  ImageIcon,
  ItalicIcon,
  MinusIcon,
  PencilIcon,
  PenLineIcon,
  Redo2Icon,
  SaveIcon,
  SquareIcon,
  TypeIcon,
  Undo2Icon,
  XIcon,
} from "@stll/ui/icons";
import { NumberInput } from "@stll/ui/number-input";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";

import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { useBrowserEditEvents } from "@/lib/files/use-browser-edit-events";
import type { Bounds } from "@/lib/pdf/page-editor/content-edit";
import {
  InlinePageContext,
  type PagePoint,
} from "@/lib/pdf/page-editor/inline-page-context";
import { MAX_PAGE_EDITOR_SOURCE_BYTES } from "@/lib/pdf/page-editor/page-editor-protocol";
import type { ContentHistory } from "@/lib/pdf/page-editor/pdf-content-history";
import {
  type ContentTool,
  PDFContentOverlay,
} from "@/lib/pdf/page-editor/pdf-content-overlay";
import {
  usePdfPublication,
  usePendingPdf,
} from "@/lib/pdf/page-editor/publish-pending-pdf";
import { useInlinePdfSave } from "@/lib/pdf/page-editor/use-inline-pdf-save";
import {
  draftChanged,
  usePDFContentSession,
} from "@/lib/pdf/page-editor/use-pdf-content-session";
import { usePDFStore } from "@/lib/pdf/pdf-context";
import { downloadFile } from "@/lib/utils";

import { findDocumentMarkAtPoint } from "./pdf-selection-actions";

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

export type InlinePdfEditorHandle = {
  toggleTools: () => void;
  history: ContentHistory;
  flush: () => Promise<boolean>;
  downloadField: () => Promise<string | null>;
  dirty: boolean;
};
export type InlinePdfBindings = Parameters<typeof useInlinePdfSave>[0] & {
  resume?: ContentHistory | undefined;
  /** Takes no edits while true. What is unsaved stays unsaved. */
  held?: boolean;
  editorRef?: Ref<InlinePdfEditorHandle> | undefined;
  onDirtyChange?: (dirty: boolean) => void;
  onAvailabilityChange?: (available: boolean) => void;
  onCloseTools?: (() => void) | undefined;
};
type ViewerInput = { buffer: ArrayBuffer; fileId: string };
type InlinePdfViewerProps = InlinePdfBindings &
  ViewerInput & {
    renderViewer: (input: ViewerInput) => ReactNode;
  };

const useInlineEditor = ({
  buffer,
  resume,
  held: heldByOwner = false,
  editorRef,
  onDirtyChange,
  ...bindings
}: InlinePdfBindings & { buffer: ArrayBuffer }) => {
  const label = useTranslations("workspaces.pdf.contentEditor");
  const publication = usePdfPublication(bindings);
  const save = useInlinePdfSave({ ...bindings, onSaved: publication.receive });
  const [bytes] = useState(() => new Uint8Array(buffer));
  const readingPage = usePDFStore((s) => {
    if (s.document?.pageSource !== "document") {
      return undefined;
    }
    return s.readingPageId ? s.document.getPageNumberForId(s.readingPageId) : 1;
  });
  const [tool, setTool] = useState<ContentTool>("editText");

  const [caret, setCaret] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const session = usePDFContentSession({
    bytes,
    resume,
    onCommit: save.commit,
  });
  const { draft, pending, run } = session;
  const dirty = publication.held || save.dirty || session.dirty;
  useExternalSyncEffect(() => {
    onDirtyChange?.(dirty);
  }, [onDirtyChange, dirty]);
  const rendered =
    session.bytes.buffer instanceof ArrayBuffer
      ? session.bytes.buffer
      : session.bytes.slice().buffer;
  const visible = useDeferredValue(rendered);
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
  const switching = visible !== rendered;
  const held = publication.held || heldByOwner;
  const busy = held || pending || switching;
  const locked = busy || draft !== null;
  const apply = () => {
    if (!draft || busy) {
      return;
    }
    if (!draftChanged(draft)) {
      session.updateDraft(null);
      return;
    }
    const { bounds, text, original } = draft;
    if (original === null) {
      run({ type: "text", text, bounds, size, bold, italic });
    } else {
      run({ type: "replace", text, bounds, original, style });
    }
  };
  const flush = async () => {
    if (draft && !pending) {
      apply();
    }
    const completion = session.completion.current;
    if (completion && !(await completion)) {
      return false;
    }
    return await save.flush();
  };
  usePendingPdf({ publication, dirty, flush, savedFieldId: save.savedFieldId });
  useBrowserEditEvents(save.live, flush);
  const toggleTools = () => {
    if (locked) {
      return;
    }
    if (expanded) {
      setExpanded(false);
      setTool("editText");
      bindings.onCloseTools?.();
    } else if (!save.saveBlockedReason) {
      session.inspect(readingPage ?? 1, () => setExpanded(true));
    }
  };
  const available = usePDFStore(
    (state) =>
      state.document?.pageSource === "document" &&
      !state.document.isXfa &&
      !state.document.document.encrypted,
  );
  const editable =
    available &&
    session.inspection.type !== "blocked" &&
    bytes.byteLength <= MAX_PAGE_EDITOR_SOURCE_BYTES;
  const { onAvailabilityChange } = bindings;
  useExternalSyncEffect(() => {
    onAvailabilityChange?.(editable);
    return () => onAvailabilityChange?.(false);
  }, [editable, onAvailabilityChange]);
  useImperativeHandle(editorRef, () => ({
    toggleTools,
    dirty,
    flush,
    downloadField: async () =>
      (await flush()) ? save.savedFieldId.current : null,
    history: session.history,
  }));
  const requestSave = () => detached(flush(), "pdf.inline-save");
  const surface = useRef<HTMLElement>(null);
  // Closing a text box returns focus to the body. Only the viewer the user
  // last touched may handle its undo shortcut, even with parked tabs mounted.
  const addressed = useRef(resume !== undefined);
  const outside = useLatestCallback((event: PointerEvent) => {
    addressed.current =
      event.target instanceof Node &&
      surface.current?.contains(event.target) === true;
    if (
      !(event.target instanceof Element) ||
      (addressed.current && event.target.closest("[data-pdf-edit]"))
    ) {
      return;
    }
    if (draft) {
      apply();
    }
    if (tool === "images" && !expanded) {
      setTool("editText");
    }
  });
  const activate = (point: PagePoint) => {
    if (locked || !editable) {
      return;
    }
    if (tool !== "editText") {
      session.inspect(point.page);
      return;
    }

    if (save.saveBlockedReason) {
      notifyUserProblem("expected", save.saveBlockedReason);
      return;
    }

    session.inspect(point.page, ({ width, height, images, lines }, read) => {
      const x = point.x * width;
      const y = point.y * height;
      const contains = ([left, top, right, bottom]: Bounds) =>
        x >= left && x <= right && y >= top && y <= bottom;
      const matches = lines.filter(
        (item) => item.text.trim().length > 0 && contains(item.bounds),
      );
      if (matches.length > 1) {
        notifyUserProblem("expected", label("failed"));
        return;
      }
      const line = matches.at(0);
      setCaret(point.caret);
      if (line) {
        read({
          type: "read",
          bounds: line.bounds,
          angle: line.angle,
          expected: line.text,
        });
        return;
      }
      const image = images.findLast((item) => contains(item.bounds));
      if (image) {
        if (!image.movable && !image.replaceable) {
          notifyUserProblem("expected", label("failed"));
          return;
        }
        setTool("images");
        return;
      }
    });
  };
  const shortcut = useLatestCallback((event: KeyboardEvent) => {
    if (
      event.target === document.body &&
      (!addressed.current || !surface.current?.checkVisibility())
    ) {
      return;
    }
    if (!isEditorShortcut(event, surface.current, draft !== null)) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "s") {
      event.preventDefault();
      requestSave();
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
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("keydown", shortcut);
      document.removeEventListener("pointerdown", outside, true);
    };
  });
  return {
    surface,
    held,
    label,
    dirty,
    session,
    activate,
    locked,
    busy,
    apply,
    save,
    requestSave,
    visible,
    switching,
    caret,
    controls: {
      tool,
      setTool,
      expanded,
      setExpanded,
      readingPage,
    },
    formatting: { formatsText, style, formatText },
  };
};

export const InlinePdfViewer = ({
  renderViewer,
  fileId,
  onCloseTools,
  ...props
}: InlinePdfViewerProps) => {
  const t = useTranslations();
  const {
    surface,
    held,
    label,
    dirty,
    session,
    activate,
    locked,
    busy,
    apply,
    save,
    requestSave,
    visible,
    switching,
    caret,
    controls: { tool, setTool, expanded, setExpanded, readingPage },
    formatting: {
      formatsText,
      style: { size, bold, italic },
      formatText,
    },
  } = useInlineEditor({ ...props, onCloseTools });
  const { draft, page, inspection } = session;
  const showDrawingTools = expanded;
  const editingDraft = draft !== null;
  return (
    <section
      ref={surface}
      inert={held}
      aria-label={label("edit")}
      className="flex h-full min-h-0 flex-col"
    >
      {save.recovery && (
        <PdfDraftConflict
          file={save.recovery.file}
          cancel={save.cancelRecovery}
          kind={save.recovery.kind}
          resolve={save.resolveRecovery}
        />
      )}
      <AlertDialog
        open={inspection.type === "signed"}
        onOpenChange={(open) => {
          if (!open && inspection.type === "signed") {
            session.dismissSignature();
            onCloseTools?.();
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{label("unsignedTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {label("unsignedDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  onClick={() => {
                    if (inspection.type === "signed") {
                      inspection.confirm();
                    }
                  }}
                >
                  {label("unsignedAction")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      {(showDrawingTools ||
        draft ||
        tool !== "editText" ||
        dirty ||
        session.canUndo ||
        session.canRedo ||
        inspection.type === "failed") && (
        <div
          data-pdf-edit=""
          className="bg-background flex flex-wrap items-center gap-1 border-b py-1 ps-2 pe-32"
        >
          {(showDrawingTools || tool !== "editText") && (
            <ToolbarIconAction
              density="toolbar"
              label={t("common.close")}
              icon={<XIcon />}
              disabled={locked}
              onClick={() => {
                setTool("editText");
                setExpanded(false);
                onCloseTools?.();
              }}
            />
          )}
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
          {!showDrawingTools && !draft && (
            <ToolbarIconAction
              density="toolbar"
              label={label("edit")}
              icon={<PencilIcon />}
              onClick={() => setExpanded(true)}
            />
          )}
          {showDrawingTools && (
            <div className="flex flex-wrap items-center gap-0.5 border-s ps-1">
              {tools.map(([name, Icon]) => (
                <ToolbarIconAction
                  key={name}
                  density="toolbar"
                  icon={<Icon />}
                  label={label(name)}
                  selected={name === tool}
                  aria-pressed={name === tool}
                  disabled={locked}
                  onClick={() => {
                    setTool(name);
                    if (name !== "editText" && readingPage !== undefined) {
                      session.inspect(readingPage);
                    }
                  }}
                />
              ))}
            </div>
          )}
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
            {editingDraft ? (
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
              <ToolbarIconAction
                density="toolbar"
                label={t("workspaces.pdf.pageEditor.saveVersion")}
                icon={<SaveIcon />}
                disabled={busy || !dirty || save.saveBlockedReason !== null}
                onClick={requestSave}
              />
            )}
          </div>
          {(inspection.type === "failed" || save.saveBlockedReason) && (
            <span role="status" className="text-muted-foreground text-xs">
              {save.saveBlockedReason ?? label("failed")}
            </span>
          )}
        </div>
      )}
      {inspection.type === "blocked" && (
        <span role="status" className="text-muted-foreground px-2 py-1 text-xs">
          {t("workspaces.pdf.pageEditor.unsupportedDescription")}
        </span>
      )}
      <div className="min-h-0 flex-1">
        <InlinePageContext
          value={{
            activate: (point, event) => {
              if (
                findDocumentMarkAtPoint({
                  root: event.currentTarget,
                  target: event.target,
                  x: event.clientX,
                  y: event.clientY,
                }) !== null
              ) {
                return;
              }
              activate(point);
            },
            overlay: (number) =>
              !switching &&
              number === page &&
              inspection.type === "ready" &&
              (editingDraft || tool !== "editText") ? (
                <div
                  data-pdf-edit=""
                  className="pointer-events-none absolute start-0 top-0 z-10 origin-top-left"
                  style={{
                    width: inspection.preview.width,
                    height: inspection.preview.height,
                    transform: "scale(var(--total-scale-factor))",
                  }}
                >
                  <PDFContentOverlay
                    width={inspection.preview.width}
                    height={inspection.preview.height}
                    session={session}
                    tool={tool}
                    size={size}
                    bold={bold}
                    italic={italic}
                    caret={caret}
                    apply={apply}
                  />
                </div>
              ) : null,
          }}
        >
          {renderViewer({ buffer: visible, fileId })}
        </InlinePageContext>
      </div>
    </section>
  );
};

const PdfDraftConflict = ({
  file,
  cancel,
  kind,
  resolve,
}: {
  kind: "diverged" | "interrupted";
  file: File;
  cancel: () => void;
  resolve: () => Promise<void>;
}) => {
  const t = useTranslations();
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          cancel();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {kind === "diverged"
              ? t("folio.versionConflictTitle")
              : t("folio.unsavedCopyKeptTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {kind === "diverged" && t("folio.unsentNewerVersion")}{" "}
            {t("folio.unsavedCopyPrivate")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </AlertDialogClose>
            }
            others={[
              <Button
                key="download"
                variant="outline"
                onClick={() => {
                  downloadFile(file, file.name, "recovery");
                }}
              >
                {t("common.download")}
              </Button>,
            ]}
            main={
              <Button
                variant={kind === "diverged" ? "destructive" : "default"}
                onClick={() => detached(resolve(), "pdf.resolve-recovery")}
              >
                {kind === "diverged"
                  ? t("folio.discardChanges")
                  : t("workspaces.pdf.pageEditor.saveVersion")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
