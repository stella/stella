import { useRef, useState } from "react";

import Bold from "@tiptap/extension-bold";
import Document from "@tiptap/extension-document";
import Heading from "@tiptap/extension-heading";
import Italic from "@tiptap/extension-italic";
import {
  BulletList,
  ListItem,
  ListKeymap,
  OrderedList,
} from "@tiptap/extension-list";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import type { Command as PMCommand } from "@tiptap/pm/state";
import type { EditorProps } from "@tiptap/pm/view";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import type { Editor } from "@tiptap/react";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import {
  AiActionIcon,
  BoldIcon,
  CheckIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ItalicIcon,
  ListIcon,
  ListOrderedIcon,
  Redo2Icon,
  RotateCcwIcon,
  Undo2Icon,
  XIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@stll/ui/menu";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import { AiRewriteControl } from "@/components/ai-rewrite-control";
import type {
  ClauseBody,
  ClauseParagraph,
} from "@/components/templates/clause-editor-types";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";

import {
  bodyKey,
  buildTrackedChangeDoc,
  type ClauseEditorReviewStatus,
  hasAlignedClauseStructure,
  isRewriteStale,
  nonHistoricalDispatch,
  resolveRewriteBaseline,
  reviewResolutionStatus,
  settleReviewPersist,
} from "./clause-ai-tracked-changes";
import "./clause-editor.css";
import { ClauseDirectiveNode } from "./clause-directive-extension";
import { clauseBodyToTipTap, tipTapToClauseBody } from "./clause-editor-tiptap";
import {
  acceptAIEditRevision,
  acceptAllChanges,
  rejectAIEditRevision,
  rejectAllChanges,
} from "./clause-tracked-change-commands";
import {
  DELETION_MARK,
  DeletionMark,
  INSERTION_MARK,
  InsertionMark,
} from "./clause-tracked-change-marks";

const isUsableEditor = (editor: Editor | null | undefined): editor is Editor =>
  editor !== null && editor !== undefined && !editor.isDestroyed;

const hasPendingTrackedChanges = (editor: Editor): boolean => {
  const { doc, schema } = editor.state;
  const insertionMark = schema.marks[INSERTION_MARK];
  const deletionMark = schema.marks[DELETION_MARK];

  return (
    (insertionMark !== undefined &&
      doc.rangeHasMark(0, doc.content.size, insertionMark)) ||
    (deletionMark !== undefined &&
      doc.rangeHasMark(0, doc.content.size, deletionMark))
  );
};

// ── Editor Component ────────────────────────────────

type AiEditState =
  | { status: "idle" }
  | { status: "prompting"; instruction: string }
  | {
      status: "generating";
      instruction: string;
      baseline: readonly ClauseParagraph[];
    }
  | {
      status: "reviewing";
      instruction: string;
      baseline: readonly ClauseParagraph[];
    };

export type { ClauseEditorReviewStatus } from "./clause-ai-tracked-changes";

export type ClauseRewrite = (
  request: Parameters<(typeof api.clauses)["ai-rewrite"]["post"]>[0],
) => Promise<ClauseParagraph[]>;

const rewriteClause: ClauseRewrite = async (request) =>
  unwrapApiResponse(await api.clauses["ai-rewrite"].post(request)).body;

type ClauseEditorProps = {
  content: ClauseParagraph[];
  onChange: (body: ClauseParagraph[]) => void;
  placeholder?: string;
  /** Fired when the editor loses focus, carrying the current body. */
  onBlur?: (body: ClauseParagraph[]) => void;
  /** Context passed to the AI refine assist (current, possibly unsaved values). */
  usageNotes?: string | undefined;
  title?: string;
  onReviewStatusChange?: (status: ClauseEditorReviewStatus) => void;
  /**
   * Fired once an AI review resolves (accept/reject) with a changed body,
   * so the caller can persist it immediately instead of waiting on the
   * normal keystroke debounce. Must resolve even when the persist fails
   * (surface the error yourself, don't reject) — a failure must NOT report
   * the "persisting" gate as "resolved" via `onReviewStatusChange`; report
   * "resolved" yourself only once the body actually reaches the server,
   * whether that's this call's own success or a later retry through the
   * normal autosave path.
   */
  onReviewResolved?: (body: ClauseParagraph[]) => Promise<unknown>;
  rewrite?: ClauseRewrite | undefined;
};

export const ClauseEditor = ({
  content,
  onChange,
  placeholder,
  onBlur,
  usageNotes,
  title,
  onReviewStatusChange,
  onReviewResolved,
  rewrite = rewriteClause,
}: ClauseEditorProps) => {
  const t = useTranslations();
  const [aiEdit, setAiEdit] = useState<AiEditState>({ status: "idle" });
  const [hunkMenu, setHunkMenu] = useState<{
    revisionId: number;
    top: number;
    left: number;
  } | null>(null);

  const getAiState = useLatestCallback(() => aiEdit);
  const emitChange = useLatestCallback(onChange);
  const emitBlur = useLatestCallback((body: ClauseParagraph[]) =>
    onBlur?.(body),
  );
  const emitReviewStatus = useLatestCallback(
    (status: ClauseEditorReviewStatus) => onReviewStatusChange?.(status),
  );
  const emitReviewResolved = useLatestCallback(
    async (body: ClauseParagraph[]) => {
      await onReviewResolved?.(body);
    },
  );
  const hasReviewResolvedHandler = useLatestCallback(
    () => onReviewResolved !== undefined,
  );

  const updateInstruction = (value: string) => {
    setAiEdit((prev) => {
      if (prev.status === "prompting") {
        return { status: "prompting", instruction: value };
      }
      if (prev.status === "reviewing") {
        return { ...prev, instruction: value };
      }
      return prev;
    });
  };

  // Last body the editor itself emitted, so the reset effect can tell an
  // external content change (dialog reset, clause switch) from the round-trip
  // of the user's own keystroke and avoid clobbering the cursor.
  const lastEmittedKeyRef = useRef(bodyKey(content));
  const containerRef = useRef<HTMLDivElement>(null);
  const rewriteRequestIdRef = useRef(0);

  // Everything passed to `useEditor` below (except event handlers) must keep
  // a stable identity across renders; the react binding re-applies changed
  // options to the live editor view, which can interleave with pending
  // ProseMirror DOM mutations and loop (require-stable-editor-options).
  // Extensions and content are creation-only anyway — the react binding never
  // reconfigures either after the editor exists — so capturing the first
  // render's values is faithful; external content changes flow through
  // `syncExternalContent` below and the placeholder through a latest getter.
  const getPlaceholder = useLatestCallback(() => placeholder ?? "");
  const [creationContent] = useState(() => clauseBodyToTipTap(content));
  const [extensions] = useState(() => [
    Document,
    Paragraph,
    Text,
    Bold,
    Italic,
    Heading.configure({ levels: [1, 2, 3] }),
    BulletList,
    OrderedList,
    ListItem,
    // Tab / Shift-Tab nesting plus smart Backspace/Delete at list edges.
    ListKeymap,
    ClauseDirectiveNode,
    InsertionMark,
    DeletionMark,
    UndoRedo,
    Placeholder.configure({
      placeholder: () => getPlaceholder(),
    }),
  ]);
  const [editorProps] = useState<EditorProps>(() => ({
    handleClick: (view, position) => {
      if (getAiState().status !== "reviewing") {
        return false;
      }
      const resolvedPosition = view.state.doc.resolve(position);
      const isTrackedChange = (mark: (typeof view.state.doc.marks)[number]) =>
        mark.type.name === INSERTION_MARK || mark.type.name === DELETION_MARK;
      const mark =
        resolvedPosition.nodeBefore?.marks.find(isTrackedChange) ??
        resolvedPosition.nodeAfter?.marks.find(isTrackedChange);
      const revisionId = mark?.attrs["revisionId"];
      if (typeof revisionId !== "number") {
        setHunkMenu(null);
        return false;
      }
      const coords = view.coordsAtPos(position);
      const rect = containerRef.current?.getBoundingClientRect();
      setHunkMenu({
        revisionId,
        top: coords.bottom - (rect?.top ?? 0),
        left: coords.left - (rect?.left ?? 0),
      });
      return false;
    },
  }));

  const editor = useEditor({
    // Inline on an SSR'd page (unlike the old modal, which only mounted
    // client-side): defer editor creation to the client so the server and
    // client DOM agree. Without this, the hydration mismatch corrupts
    // ProseMirror's DOM<->position mapping and text selection stops working.
    immediatelyRender: false,
    content: creationContent,
    editorProps,
    extensions,
    onUpdate: ({ editor: e }) => {
      if (getAiState().status === "reviewing") {
        if (hasPendingTrackedChanges(e)) {
          return;
        }

        const resolvedBody = tipTapToClauseBody(e.getJSON());
        const resolvedKey = bodyKey(resolvedBody);
        const changed = resolvedKey !== lastEmittedKeyRef.current;
        lastEmittedKeyRef.current = resolvedKey;
        e.setEditable(true, false);
        setHunkMenu(null);
        setAiEdit({ status: "idle" });
        const persistHandlerPresent = hasReviewResolvedHandler();
        emitReviewStatus(
          reviewResolutionStatus(changed, persistHandlerPresent),
        );
        if (changed) {
          emitChange(resolvedBody);
          if (persistHandlerPresent) {
            // The accepted body still has to reach the server: keep
            // version-save actions gated on "persisting" until it does. The
            // persist call (onReviewResolved) reports "resolved" itself once
            // it actually succeeds; a failure surfaces its own toast and
            // leaves the gate blocked for a later successful retry (see
            // settleReviewPersist's doc for the full contract) instead of
            // unblocking unconditionally here.
            const persistReviewedBody = async () => {
              await emitReviewResolved(resolvedBody);
            };
            detached(
              settleReviewPersist(persistReviewedBody, (error) => {
                getAnalytics().captureError(error, {
                  fingerprintKey: "ClauseEditor.onUpdate:failure",
                  scope: {
                    type: "handler",
                    handlerId: "ClauseEditor.onUpdate:failure",
                  },
                });
                notifyUserError(error, t("clauses.saveFailed"), {
                  description: userErrorFromThrown(
                    error,
                    t("common.unexpectedError"),
                  ),
                });
              }),
              "clause-editor.settle-review-persist",
            );
          }
          // Without onReviewResolved there is no incremental persist to wait
          // on — reviewResolutionStatus already reported "resolved" above,
          // and the caller's own save flow (e.g. the create/edit dialog's
          // form submit) persists the accepted body later, by design.
        }
        return;
      }
      const body = tipTapToClauseBody(e.getJSON());
      lastEmittedKeyRef.current = bodyKey(body);
      emitChange(body);
    },
    onBlur: ({ editor: e }) => {
      if (getAiState().status === "reviewing") {
        return;
      }
      emitBlur(tipTapToClauseBody(e.getJSON()));
    },
  });

  // With the options identity-stable, ProseMirror only re-evaluates the
  // captured placeholder callback when view props are re-applied or a
  // transaction commits. Re-apply them exactly when the placeholder changes
  // so it updates without reintroducing per-render option churn.
  useExternalSyncEffect(() => {
    if (!isUsableEditor(editor)) {
      return;
    }
    editor.setOptions({});
  }, [editor, placeholder]);

  // Re-seed the editor only on an external content change (not on the user's
  // own edits, whose key we already recorded above).
  const contentKey = bodyKey(content);
  const editorReady = isUsableEditor(editor);

  const syncExternalContent = useLatestCallback(() => {
    if (!isUsableEditor(editor)) {
      return undefined;
    }
    const currentAiState = getAiState();
    if (currentAiState.status === "reviewing") {
      if (contentKey !== bodyKey(currentAiState.baseline)) {
        setAiEdit({ status: "idle" });
        emitReviewStatus("resolved");
        editor.setEditable(true, false);
        setHunkMenu(null);
        editor
          .chain()
          .setMeta("addToHistory", false)
          .setContent(clauseBodyToTipTap(content), { emitUpdate: false })
          .run();
        lastEmittedKeyRef.current = contentKey;
      }
      return undefined;
    }
    if (contentKey !== lastEmittedKeyRef.current) {
      editor.commands.setContent(clauseBodyToTipTap(content), {
        emitUpdate: false,
      });
      lastEmittedKeyRef.current = contentKey;
    }
    return undefined;
  });
  useExternalSyncEffect(syncExternalContent, [contentKey, syncExternalContent]);

  // The editor's actual on-screen content, not the `content` prop: the
  // debounced autosave means the prop can lag behind live keystrokes (an
  // unsaved edit sits in the editor until the debounce/blur flushes it),
  // so an AI rewrite must be built against what's live, not the stale prop.
  // Falls back to the prop only if the editor instance is gone.
  const getLiveBody = (): ClauseBody =>
    isUsableEditor(editor) ? tipTapToClauseBody(editor.getJSON()) : content;

  const runRewrite = async (
    instruction: string,
    baseline: readonly ClauseParagraph[],
  ) => {
    const trimmed = instruction.trim();
    if (trimmed === "") {
      return;
    }
    const generatingState = {
      status: "generating",
      instruction: trimmed,
      baseline,
    } as const;
    const requestId = rewriteRequestIdRef.current + 1;
    rewriteRequestIdRef.current = requestId;
    setAiEdit(generatingState);
    // Lock the editor for the request's duration: `baseline` is captured
    // now, and the tracked-change doc built below is index-aligned to it.
    // A concurrent keystroke while the rewrite streams would desync the
    // live doc from `baseline` and corrupt that alignment.
    if (isUsableEditor(editor)) {
      editor.setEditable(false, false);
    }
    const rewrittenResult = await Result.tryPromise(async () =>
      rewrite({
        // The request body schema wants a mutable array; `baseline` stays
        // `readonly` everywhere else in this module (it's never mutated,
        // just read and compared) — copy only at this serialization boundary.
        body: [...baseline],
        instruction: trimmed,
        usageNotes: usageNotes ?? null,
        title: title ?? null,
      }),
    );

    if (requestId !== rewriteRequestIdRef.current) {
      // Superseded by a newer request or a cancel — whichever owns the
      // current attempt also owns editor editability; don't touch it.
      return;
    }
    if (isRewriteStale(getLiveBody(), baseline)) {
      // The live doc moved since `baseline` was captured (e.g. an external
      // content reset synced in mid-generation) — the hunks built below are
      // index-aligned to `baseline` and would misapply against it.
      setAiEdit({ status: "idle" });
      if (isUsableEditor(editor)) {
        editor.setEditable(true, false);
      }
      return;
    }
    if (rewrittenResult.isErr()) {
      getAnalytics().captureError(rewrittenResult.error.cause, {
        fingerprintKey: "ClauseEditor.runRewrite:cause",
        scope: { type: "handler", handlerId: "ClauseEditor.runRewrite:cause" },
      });
      notifyUserError(rewrittenResult.error, t("ai.editWithAI"), {
        description: userErrorFromThrown(
          rewrittenResult.error.cause,
          t("common.unexpectedError"),
        ),
      });
      setAiEdit({ status: "prompting", instruction: trimmed });
      if (isUsableEditor(editor)) {
        editor.setEditable(true, false);
      }
      return;
    }
    if (!isUsableEditor(editor)) {
      setAiEdit({ status: "idle" });
      return;
    }

    const rewritten = rewrittenResult.value;
    if (!hasAlignedClauseStructure(baseline, rewritten)) {
      notifyUserProblem("expected", t("ai.editWithAI"), {
        description: t("clauses.aiStructureChanged"),
      });
      setAiEdit({ status: "prompting", instruction: trimmed });
      editor.setEditable(true, false);
      return;
    }

    const { doc, revisionIds } = buildTrackedChangeDoc(baseline, rewritten);
    if (revisionIds.length === 0) {
      stellaToast.add({
        type: "info",
        title: t("ai.editWithAI"),
        description: t("clauses.noChanges"),
      });
      setAiEdit({ status: "idle" });
      editor.setEditable(true, false);
      return;
    }

    const reviewingState = {
      status: "reviewing",
      instruction: trimmed,
      baseline,
    } as const;
    editor
      .chain()
      .setMeta("addToHistory", false)
      .setContent(doc, { emitUpdate: false })
      .run();
    editor.setEditable(false, false);
    setHunkMenu(null);
    setAiEdit(reviewingState);
    emitReviewStatus("pending");
  };

  const submitAiEdit = () => {
    if (aiEdit.status === "idle" || aiEdit.status === "generating") {
      return;
    }
    const baseline = resolveRewriteBaseline(aiEdit, getLiveBody());
    if (aiEdit.status === "reviewing" && isUsableEditor(editor)) {
      editor
        .chain()
        .setMeta("addToHistory", false)
        .setContent(clauseBodyToTipTap(baseline), { emitUpdate: false })
        .run();
      editor.setEditable(true, false);
      setHunkMenu(null);
      emitReviewStatus("resolved");
    }
    detached(
      runRewrite(aiEdit.instruction, baseline),
      "clause-editor.run-rewrite",
    );
  };

  const startAiEdit = (instruction: string) => {
    if (aiEdit.status !== "idle") {
      return;
    }
    detached(
      runRewrite(instruction, getLiveBody()),
      "clause-editor.run-rewrite",
    );
  };

  const runResolveCommand = (command: PMCommand) => {
    if (!isUsableEditor(editor)) {
      return;
    }
    setHunkMenu(null);
    editor.commands.command(({ state, dispatch }) =>
      command(state, nonHistoricalDispatch(dispatch)),
    );
  };

  const acceptAll = () => runResolveCommand(acceptAllChanges());
  const rejectAll = () => runResolveCommand(rejectAllChanges());
  const acceptHunk = (revisionId: number) =>
    runResolveCommand(acceptAIEditRevision(revisionId));
  const rejectHunk = (revisionId: number) =>
    runResolveCommand(rejectAIEditRevision(revisionId));

  const toggleAiEdit = () => {
    if (aiEdit.status === "idle") {
      setAiEdit({ status: "prompting", instruction: "" });
      return;
    }
    if (aiEdit.status === "reviewing") {
      rejectAll();
      return;
    }
    // Cancel a prompt or an in-flight generation. Bumping the request id
    // makes runRewrite's stale-response check skip restoring editability,
    // so this is the only place that does it for a cancelled generation.
    rewriteRequestIdRef.current += 1;
    setAiEdit({ status: "idle" });
    if (isUsableEditor(editor)) {
      editor.setEditable(true, false);
    }
  };

  const toggleBold = () => {
    if (!isUsableEditor(editor)) {
      return;
    }

    editor.chain().focus().toggleBold().run();
  };

  const toggleItalic = () => {
    if (!isUsableEditor(editor)) {
      return;
    }

    editor.chain().focus().toggleItalic().run();
  };

  const toggleHeading = (level: 1 | 2 | 3) => {
    if (!isUsableEditor(editor)) {
      return;
    }

    editor.chain().focus().toggleHeading({ level }).run();
  };

  const toggleBulletList = () => {
    if (!isUsableEditor(editor)) {
      return;
    }

    editor.chain().focus().toggleBulletList().run();
  };

  const toggleOrderedList = () => {
    if (!isUsableEditor(editor)) {
      return;
    }

    editor.chain().focus().toggleOrderedList().run();
  };

  const undo = () => {
    if (!isUsableEditor(editor)) {
      return;
    }

    editor.chain().focus().undo().run();
  };

  const redo = () => {
    if (!isUsableEditor(editor)) {
      return;
    }

    editor.chain().focus().redo().run();
  };

  const manualNumber = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      if (!current?.isFocused) {
        return false;
      }
      const { empty, $from } = current.state.selection;
      const { parent } = $from;
      return (
        empty &&
        parent.type.name === "paragraph" &&
        parent.content.size === 2 &&
        $from.parentOffset === 2 &&
        /^\p{Decimal_Number}\.$/u.test(parent.textContent) &&
        !current.isActive("orderedList")
      );
    },
  });
  const canUndo = editorReady && editor.can().undo();
  const canRedo = editorReady && editor.can().redo();
  const reviewing = aiEdit.status === "reviewing";
  const aiActive = aiEdit.status !== "idle";
  // Formatting/undo commands dispatch transactions directly, bypassing
  // TipTap's `editable: false` (which only blocks direct DOM interaction),
  // so the toolbar must disable them itself during review and generation.
  const editingLocked = reviewing || aiEdit.status === "generating";
  const formattingDisabledReason = reviewing
    ? t("common.finishReview")
    : t("common.loading");
  const historyDisabledReason =
    editingLocked || !editorReady ? formattingDisabledReason : undefined;

  return (
    // Stop modifier key combos from propagating to global
    // hotkeys (e.g., Cmd+B toggles sidebar otherwise).
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- non-interactive editor wrapper; onKeyDown only stops modifier combos reaching global hotkeys, real input is the contenteditable inside
    <div
      className="clause-editor relative rounded-md border"
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey) {
          e.stopPropagation();
        }
      }}
      ref={containerRef}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-0.5 border-b px-2.5 py-2">
        <Button
          aria-label={t("folio.undo")}
          disabled={!canUndo || editingLocked}
          disabledReason={
            historyDisabledReason ??
            t("legalReader.annotations.history.nothingToUndo")
          }
          onClick={undo}
          size="icon-xs"
          title={t("folio.undo")}
          type="button"
          variant="ghost"
        >
          <Undo2Icon className="size-3.5" />
        </Button>
        <Button
          aria-label={t("folio.redo")}
          disabled={!canRedo || editingLocked}
          disabledReason={
            historyDisabledReason ??
            t("legalReader.annotations.history.nothingToRedo")
          }
          onClick={redo}
          size="icon-xs"
          title={t("folio.redo")}
          type="button"
          variant="ghost"
        >
          <Redo2Icon className="size-3.5" />
        </Button>
        <div className="bg-border mx-1 h-4 w-px" />
        <Button
          aria-label={t("folio.bold")}
          className={cn(editorReady && editor.isActive("bold") && "bg-muted")}
          disabled={!editorReady || editingLocked}
          disabledReason={formattingDisabledReason}
          onClick={toggleBold}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <BoldIcon className="size-3.5" />
        </Button>
        <Button
          aria-label={t("folio.italic")}
          className={cn(editorReady && editor.isActive("italic") && "bg-muted")}
          disabled={!editorReady || editingLocked}
          disabledReason={formattingDisabledReason}
          onClick={toggleItalic}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <ItalicIcon className="size-3.5" />
        </Button>
        <div className="bg-border mx-1 h-4 w-px" />
        <div className="hidden items-center gap-0.5 sm:flex">
          <Button
            aria-label="H1"
            className={cn(
              editorReady &&
                editor.isActive("heading", { level: 1 }) &&
                "bg-muted",
            )}
            disabled={!editorReady || editingLocked}
            disabledReason={formattingDisabledReason}
            onClick={() => toggleHeading(1)}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <Heading1Icon className="size-3.5" />
          </Button>
          <Button
            aria-label="H2"
            className={cn(
              editorReady &&
                editor.isActive("heading", { level: 2 }) &&
                "bg-muted",
            )}
            disabled={!editorReady || editingLocked}
            disabledReason={formattingDisabledReason}
            onClick={() => toggleHeading(2)}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <Heading2Icon className="size-3.5" />
          </Button>
          <Button
            aria-label="H3"
            className={cn(
              editorReady &&
                editor.isActive("heading", { level: 3 }) &&
                "bg-muted",
            )}
            disabled={!editorReady || editingLocked}
            disabledReason={formattingDisabledReason}
            onClick={() => toggleHeading(3)}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <Heading3Icon className="size-3.5" />
          </Button>
        </div>
        <div className="sm:hidden">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  aria-label="H1, H2, H3"
                  disabled={!editorReady || editingLocked}
                  disabledReason={formattingDisabledReason}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                />
              }
            >
              H
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {([1, 2, 3] as const).map((level) => (
                <DropdownMenuItem
                  key={level}
                  onClick={() => toggleHeading(level)}
                >
                  H{level}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="bg-border mx-1 h-4 w-px" />
        <Button
          aria-label={t("folio.bulletList")}
          className={cn(
            editorReady && editor.isActive("bulletList") && "bg-muted",
          )}
          disabled={!editorReady || editingLocked}
          disabledReason={formattingDisabledReason}
          onClick={toggleBulletList}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <ListIcon className="size-3.5" />
        </Button>
        <Button
          aria-label={t("folio.numberedList")}
          tooltip={
            <span className="block max-w-64 text-wrap">
              {t("clauses.formattingPreviewHint")}
            </span>
          }
          className={cn(
            editorReady && editor.isActive("orderedList") && "bg-muted",
          )}
          disabled={!editorReady || editingLocked}
          disabledReason={formattingDisabledReason}
          onClick={toggleOrderedList}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <ListOrderedIcon className="size-3.5" />
        </Button>

        <AiRewriteControl
          className={cn("ms-auto", aiActive && "bg-muted")}
          disabled={!editorReady || aiActive}
          isPending={aiEdit.status === "generating"}
          onRewrite={startAiEdit}
        />
      </div>

      <EditorContent className={cn(aiActive && "pb-16")} editor={editor} />

      {hunkMenu && reviewing ? (
        <HunkMenu
          left={hunkMenu.left}
          onAccept={() => acceptHunk(hunkMenu.revisionId)}
          onReject={() => rejectHunk(hunkMenu.revisionId)}
          top={hunkMenu.top}
        />
      ) : null}

      {manualNumber && !aiActive && (
        <p
          role="status"
          className="text-muted-foreground border-t px-4 py-3 text-xs leading-relaxed"
        >
          {t("clauses.formattingPreviewHint")}
        </p>
      )}

      {aiEdit.status === "idle" ? null : (
        <AiEditBar
          instruction={aiEdit.instruction}
          onAcceptAll={acceptAll}
          onCancel={toggleAiEdit}
          onInstructionChange={updateInstruction}
          onRejectAll={rejectAll}
          onSubmit={submitAiEdit}
          status={aiEdit.status}
        />
      )}
    </div>
  );
};

type HunkMenuProps = {
  top: number;
  left: number;
  onAccept: () => void;
  onReject: () => void;
};

const HunkMenu = ({ top, left, onAccept, onReject }: HunkMenuProps) => {
  const t = useTranslations();

  return (
    <div
      className="bg-popover absolute z-20 flex items-center gap-0.5 rounded-md border p-0.5 shadow-md"
      style={{ top, left }}
    >
      <Button
        aria-label={t("common.accept")}
        onClick={onAccept}
        size="icon-xs"
        title={t("common.accept")}
        type="button"
        variant="ghost"
      >
        <CheckIcon className="size-3.5" />
      </Button>
      <Button
        aria-label={t("docxReview.reject")}
        onClick={onReject}
        size="icon-xs"
        title={t("docxReview.reject")}
        type="button"
        variant="ghost"
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
};

// ── AI edit bar ─────────────────────────────────────

type AiEditBarProps = {
  status: "prompting" | "generating" | "reviewing";
  instruction: string;
  onInstructionChange: (value: string) => void;
  onSubmit: () => void;
  onAcceptAll: () => void;
  onRejectAll: () => void;
  onCancel: () => void;
};

const AiEditBar = ({
  status,
  instruction,
  onInstructionChange,
  onSubmit,
  onAcceptAll,
  onRejectAll,
  onCancel,
}: AiEditBarProps) => {
  const t = useTranslations();
  const generating = status === "generating";
  const reviewing = status === "reviewing";

  return (
    <div className="bg-popover absolute inset-x-0 bottom-2 z-10 mx-auto flex w-[min(92%,32rem)] flex-col gap-2 rounded-lg border p-2 shadow-lg">
      <div className="flex items-start gap-2">
        <AiActionIcon className="text-muted-foreground mt-2 size-3.5 shrink-0" />
        <Textarea
          aria-label={t("ai.refinePlaceholder")}
          autoFocus
          className="min-h-9 flex-1 resize-none text-sm"
          disabled={generating}
          onChange={(e) => onInstructionChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              onSubmit();
            }
          }}
          placeholder={t("ai.refinePlaceholder")}
          value={instruction}
        />
      </div>
      <div className="flex items-center justify-end gap-2">
        {reviewing ? (
          <Button onClick={onRejectAll} size="sm" type="button" variant="ghost">
            <XIcon className="size-3.5" />
            {t("docxReview.rejectAll")}
          </Button>
        ) : (
          <Button onClick={onCancel} size="sm" type="button" variant="ghost">
            {t("common.cancel")}
          </Button>
        )}
        <Button
          disabled={generating || instruction.trim() === ""}
          disabledReason={
            generating ? t("common.loading") : t("common.enterInstruction")
          }
          onClick={onSubmit}
          size="sm"
          type="button"
          variant={reviewing ? "ghost" : undefined}
        >
          <AiEditSubmitIcon
            generating={generating}
            label={t("common.loading")}
            reviewing={reviewing}
          />
          {reviewing ? t("common.regenerate") : t("ai.editWithAI")}
        </Button>
        {reviewing ? (
          <Button onClick={onAcceptAll} size="sm" type="button">
            <CheckIcon className="size-3.5" />
            {t("docxReview.acceptAll")}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

const AiEditSubmitIcon = ({
  generating,
  label,
  reviewing,
}: {
  generating: boolean;
  label: string;
  reviewing: boolean;
}) => {
  if (generating) {
    return <Loader className="size-3.5" label={label} size="sm" />;
  }
  if (reviewing) {
    return <RotateCcwIcon className="size-3.5" />;
  }
  return <AiActionIcon className="size-3.5" />;
};
