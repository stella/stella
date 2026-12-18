import { Suspense, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { EditorView } from "@tiptap/pm/view";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { CHAT_SKILL_DOCUMENT } from "@stll/api-contract";
import { isDeclinedChatToolCall } from "@stll/api-contract/chat-declined-call";
import {
  DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE,
  DOCX_SUGGESTION_SURFACE,
  docxReviewScopeError,
} from "@stll/api-contract/chat-docx-suggestions";
/**
 * Template Studio chat — the general document chat engine (same
 * backend, composer, tool surface, and persistence as the DOCX file
 * overlay) mounted over the Studio's Folio editor.
 *
 * Differences from the file overlay:
 *   - context is `activeTemplate` (org-scoped template, no entity);
 *   - the model gets `suggest_template_fields` plus the general tools;
 *   - `suggest_changes` operations land as in-document
 *     AISuggestions (decorations + stepper + cards) instead of the
 *     inspector review panel. Accepting a `{{field}}` replacement also
 *     registers the field in the Studio session.
 */
import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import type { HandlerExceptionScope } from "@stll/errors";
import { executeFolioToolCall } from "@stll/folio-agents";
import type {
  FolioAgentBridge,
  FolioAgentToolOptions,
} from "@stll/folio-agents";
import type { FolioToolCallResultFor } from "@stll/folio-agents/tool-contract";
import {
  getFolioDocumentOperationIssues,
  getFolioDocumentOperationReceipts,
} from "@stll/folio-core";
import type {
  FolioAIEditSkippedOperation,
  FolioAIEditSkipReason,
  FolioDocumentOperationBatch,
  FolioDocumentOperationResult,
} from "@stll/folio-core";
import {
  setAISuggestionsMeta,
  setFocusedSuggestionMeta,
} from "@stll/folio-react";
import type {
  AISuggestionPreset,
  DocxEditorRef,
  FolioAIEditSnapshot,
} from "@stll/folio-react";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { COMPOSER_TEXT_CLASS } from "@stll/ui/composer";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  ChatThreadCard,
  PromptBar,
  SuggestionCard,
  SuggestionStepper,
} from "@/components/ai-suggestions/host";
import type { PromptBarPresetScope } from "@/components/ai-suggestions/host";
import { scrollEditorToPos } from "@/components/ai-suggestions/scroll-editor-to-pos";
import { withBlockTextHashes } from "@/components/ai-suggestions/snapshot-blocks";
import {
  CHAT_SEND_KEPT,
  useChatEditor,
} from "@/components/chat-editor-provider";
import type {
  ChatInputDraft,
  ChatSendOutcome,
} from "@/components/chat-editor-provider";
import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { ChatComposerDock } from "@/components/chat/chat-composer-dock";
import { ChatMattersContext } from "@/components/chat/chat-matters-context";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import {
  projectCanonicalChatUIMessages,
  selectUnresolvedFolioAgentDocToolCallParts,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/components/chat/chat-ui-tools";
import type {
  ApprovalToolName,
  PersistedChatMessage,
  UnresolvedFolioAgentDocToolCallPart,
} from "@/components/chat/chat-ui-tools";
import { DockedChatStackProvider } from "@/components/chat/docked-chat-stack";
import { useAIKeyGate } from "@/components/require-ai-key";
import { isInputType } from "@/components/templates/template-field-manifest";
import { SUGGEST_TEMPLATE_FIELDS_TOOL_SCOPE } from "@/features/chat/chat-query-contract";
import { useChatSession } from "@/features/chat/hooks/use-chat-session";
import { useChatThreadRuntime } from "@/features/chat/hooks/use-chat-thread-runtime";
import { useChatUserContext } from "@/features/chat/hooks/use-chat-user-context";
import {
  buildChatRequestMessage,
  buildChatTextMessage,
} from "@/features/chat/lib/build-chat-request-message";
import {
  chatThreadOptions,
  templateChatThreadOptions,
} from "@/features/chat/queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { ChatAnonymizationLayer } from "@/lib/anonymize/use-chat-anonymization-layer";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  getChatSendMode,
  useChatAnonymized,
} from "@/lib/chat-anonymized-store";
import { CHAT_EDIT_APPLY_MODE } from "@/lib/chat-edit-mode";
import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadId, ChatThreadRef } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { inputTypeValueKind } from "@/lib/value-types";
import { suggestionChange } from "@/routes/knowledge/-components/template-studio-edits";
import type { StudioChange } from "@/routes/knowledge/-components/template-studio-edits";
import { useTemplateStudioStore } from "@/routes/knowledge/-components/template-studio-store";
import {
  buildOperationSpecs,
  buildReplacementSuggestions,
  extractFieldMarkerPath,
  filledByForFieldMeta,
  isReviewableStudioSuggestion,
  operationFingerprint,
  resolveStudioSuggestions,
  reviewableStudioSuggestions,
  settleStudioPreviews,
  streamedStudioOperations,
  toTemplateEditOperation,
} from "@/routes/knowledge/-components/template-studio-suggestions";
import type {
  BuildReplaceSpecArgs,
  DocxEditOperation,
  ReplacementSpec,
  StudioSuggestion,
  SuggestedFieldMeta,
} from "@/routes/knowledge/-components/template-studio-suggestions";

const SUGGEST_FIELDS_PRESET_ID = "suggest-template-fields";

/** Snapshot handed to folio when the Studio editor has not produced one yet. */
const EMPTY_EDIT_SNAPSHOT: FolioAIEditSnapshot = { blocks: [], anchors: {} };

const capturePromptSubmitError = (
  error: unknown,
  scope: HandlerExceptionScope,
): void => {
  getAnalytics().captureError(error, {
    fingerprintKey: "capturePromptSubmitError:failure",
    scope,
  });
};

type TemplateStudioChatProps = {
  templateId: string;
  /** Template DOCX file name — context label for the model + placeholder. */
  fileName: string;
  editorRef: RefObject<DocxEditorRef | null>;
  /** Reactive live PM view (Folio creates it lazily and re-reports). */
  editorView: EditorView | null;
  documentChangeRef: RefObject<
    ((doc: EditorView["state"]["doc"]) => void) | null
  >;
  /** Read the page's live view ref — fresher than the reactive prop. */
  getView: () => EditorView | null;
  /** Force Folio's lazily created PM view (it defers until interaction). */
  ensureView: () => void;
  /** Ensure + await the lazily created PM view (resolves null if it never
   *  materialises within a few frames). */
  awaitView: () => Promise<EditorView | null>;
  /** Write to the document as one operation batch; false when refused. */
  write: (change: StudioChange) => boolean;
};

// The thread card docks in the composer's column; the stack ties them.
export const TemplateStudioChat = (props: TemplateStudioChatProps) => {
  const t = useTranslations();

  return (
    <DockedChatStackProvider>
      <Suspense
        fallback={
          <div
            aria-busy="true"
            className="pointer-events-none absolute inset-x-0 bottom-8 flex justify-center"
          >
            <Loader className="size-4" label={t("common.loading")} size="sm" />
          </div>
        }
      >
        <ResolvedTemplateStudioChat {...props} />
      </Suspense>
    </DockedChatStackProvider>
  );
};

/**
 * Resolves the per-template thread mapping (org + user scoped,
 * server-side) so reopening a template resumes its latest thread,
 * mirroring how .docx file tabs resolve theirs via `file-thread`.
 */
/**
 * A scoped preset send waiting for its fresh thread. The rotate
 * remounts the inner surface (key change); the new instance picks
 * this up on mount and dispatches it with the named tool scope, so
 * the preset turn always starts a clean thread and the backend
 * restricts it to the suggest-template-fields allowlist.
 */
type ScopedPresetSend = {
  text: string;
};

const ResolvedTemplateStudioChat = (props: TemplateStudioChatProps) => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const { data: chatThreadId } = useSuspenseQuery(
    templateChatThreadOptions({
      activeOrganizationId,
      key: { templateId: props.templateId, userId },
    }),
  );
  const [pendingPresetSend, setPendingPresetSend] =
    useState<ScopedPresetSend | null>(null);

  // "New chat" rotates the server-side mapping to a fresh thread and
  // swaps the cached id; the key change remounts the inner surface
  // (which also drops the previous thread's in-document suggestions).
  const rotateThread = async (): Promise<boolean> => {
    const rotated = await Result.tryPromise(async () => {
      const response = await api.chat["template-thread"].rotate.post({
        templateId: toSafeId<"template">(props.templateId),
      });
      return unwrapApiResponse(response);
    });
    if (Result.isError(rotated)) {
      getAnalytics().captureError(rotated.error, {
        fingerprintKey: "ResolvedTemplateStudioChat.rotateThread:failure",
        scope: {
          type: "handler",
          handlerId: "ResolvedTemplateStudioChat.rotateThread:failure",
        },
      });
      notifyUserError(rotated.error, t("common.somethingWentWrong"));
      return false;
    }
    queryClient.setQueryData(
      templateChatThreadOptions({
        activeOrganizationId,
        key: { templateId: props.templateId, userId },
      }).queryKey,
      toChatThreadId(rotated.value.threadId),
    );
    return true;
  };

  // Scoped preset: rotate first so the turn ALWAYS starts a fresh
  // thread, then hand the send to the remounted inner instance. The
  // cache swap and the pending-send state land in the same commit,
  // so only the new instance ever sees the request.
  const handleScopedPresetSend = async (request: ScopedPresetSend) => {
    const rotated = await rotateThread();
    if (rotated) {
      setPendingPresetSend(request);
    }
  };

  return (
    <TemplateStudioChatInner
      key={chatThreadId}
      chatThreadId={chatThreadId}
      onNewThread={() => {
        detached(rotateThread(), "template-studio-chat.rotate-thread");
      }}
      onScopedPresetSend={(request) => {
        detached(
          handleScopedPresetSend(request),
          "template-studio-chat.scoped-preset-send",
        );
      }}
      pendingPresetSend={pendingPresetSend}
      onPendingPresetSendHandled={() => {
        setPendingPresetSend(null);
      }}
      {...props}
    />
  );
};

type TemplateStudioChatInnerProps = TemplateStudioChatProps & {
  chatThreadId: ChatThreadId;
  onNewThread: () => void;
  onScopedPresetSend: (request: ScopedPresetSend) => void;
  pendingPresetSend: ScopedPresetSend | null;
  onPendingPresetSendHandled: () => void;
};

const TemplateStudioChatInner = ({
  templateId,
  fileName,
  editorRef,
  editorView,
  documentChangeRef,
  getView,
  ensureView,
  awaitView,
  write,
  chatThreadId,
  onNewThread,
  onScopedPresetSend,
  pendingPresetSend,
  onPendingPresetSendHandled,
}: TemplateStudioChatInnerProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const userContext = useChatUserContext();
  const getUserContext = useLatestCallback(() => userContext);
  const showToolCallDetails = false;
  const upsertField = useTemplateStudioStore((s) => s.upsertField);

  // ---- editor readiness gate ------------------------------------------------
  // Folio's PM view exists almost immediately, but there is a window
  // where `createAIEditSnapshot()` still returns null. A send in that
  // window gives the model no editable blocks. Poll until the first
  // non-null snapshot, then stop (mirrors the file overlay).
  // oxlint-disable-next-line react/refs -- mount-time seed of readiness from the imperative Folio editor instance; the ref read runs once in the useState initializer, and the poll below keeps it in sync
  const [editorReady, setEditorReady] = useState(() =>
    Boolean(editorRef.current?.createAIEditSnapshot()),
  );
  useExternalSyncEffect(() => {
    if (editorReady) {
      return undefined;
    }
    ensureView();
    // Every check runs from a timer, the first one at once: a view that
    // became ready after the render is picked up on the next task. Once
    // ready, this effect's cleanup stops the timers.
    const probe = () => {
      if (editorRef.current?.createAIEditSnapshot()) {
        setEditorReady(true);
      }
    };
    const first = window.setTimeout(probe, 0);
    const id = window.setInterval(() => {
      ensureView();
      probe();
    }, 80);
    // Never gate the input forever; `canSubmitNow` re-checks the
    // snapshot at submit time anyway.
    const fallback = window.setTimeout(() => {
      window.clearInterval(id);
      setEditorReady(true);
    }, 3000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
      window.clearTimeout(fallback);
    };
  }, [editorReady, editorRef, ensureView]);

  // ---- per-turn template context --------------------------------------------

  /** Snapshot most recently sent to the model — its block ids are the
   *  ones tool operations reference, so op→text resolution reads it. */
  const lastSentSnapshotRef = useRef<FolioAIEditSnapshot | null>(null);
  const activeScopedPresetTurnMessageIdRef = useRef<string | null>(null);
  const getActiveTemplate = useLatestCallback(() => {
    const snapshot = editorRef.current?.createAIEditSnapshot() ?? null;
    lastSentSnapshotRef.current = snapshot;
    return {
      templateId,
      fileName,
      ...(snapshot === null
        ? {}
        : { docxEditSnapshot: { blocks: withBlockTextHashes(snapshot) } }),
    };
  });

  // ---- in-document suggestions ----------------------------------------------

  const [decorations, setDecorations] = useState<StudioSuggestion[]>([]);
  const suggestions = useMemo(
    () => reviewableStudioSuggestions(decorations),
    [decorations],
  );
  useMountEffect(() => {
    documentChangeRef.current = (doc) => {
      setDecorations((previous) => {
        if (!previous.some((item) => item.status === "pending")) {
          return previous;
        }
        const resolve = resolveStudioSuggestions(doc);
        const next = previous.map((item): StudioSuggestion => {
          if (item.status !== "pending") {
            return item;
          }
          const anchor = resolve(item);
          if (!anchor) {
            return { ...item, status: "stale" };
          }
          if (
            anchor.sourceText === item.sourceText &&
            anchor.offset === item.offset &&
            anchor.range.from === item.range.from &&
            anchor.range.to === item.range.to
          ) {
            return item;
          }
          return { ...item, ...anchor };
        });
        return next.some((item, index) => item !== previous[index])
          ? next
          : previous;
      });
    };
    return () => {
      documentChangeRef.current = null;
    };
  });
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  // Field metadata per suggestion id, consumed on accept (AISuggestion
  // itself carries only text + range + display badges). Created once and
  // mutated in place (never reassigned), so a stable useState value works
  // without the rebuild-every-render cost of `useRef(new Map())`.
  const [fieldMetaMap] = useState(() => new Map<string, SuggestedFieldMeta>());
  // Accept side-effects per suggestion id (bilingual-mirror flow).
  const [mirrorAcceptHandlers] = useState(() => new Map<string, () => void>());

  // The page queues bilingual-mirror proposals through the store; this
  // surface places them because it is the Studio's only suggestion
  // decoration writer (a second writer would clobber the decorations).
  const clearMirrorRequests = useTemplateStudioStore(
    (s) => s.clearMirrorRequests,
  );
  const placeMirrorRequests = useLatestCallback((view: EditorView) => {
    const { pendingMirrorRequests } = useTemplateStudioStore.getState();
    if (pendingMirrorRequests.length === 0) {
      return;
    }
    const specs = pendingMirrorRequests.map(({ spec, onAccepted }) => ({
      ...spec,
      registerMeta: (suggestionId: string) => {
        spec.registerMeta?.(suggestionId);
        if (onAccepted) {
          mirrorAcceptHandlers.set(suggestionId, onAccepted);
        }
      },
    }));
    const { suggestions: created } = buildReplacementSuggestions(
      view.state.doc,
      specs,
    );
    if (created.length > 0) {
      setDecorations((prev) => [...prev, ...created]);
    }
    clearMirrorRequests();
  });
  // A proposal queued while the live view is up lands as it arrives; one
  // queued before this surface mounted, or before the view existed, keeps
  // its place in the queue until the view is there.
  useExternalSyncEffect(() => {
    let active = true;
    if (useTemplateStudioStore.getState().pendingMirrorRequests.length > 0) {
      detached(
        awaitView().then((view) => {
          if (active && view) {
            placeMirrorRequests(view);
          }
          return undefined;
        }),
        "template-studio-chat.place-queued-mirrors",
      );
    }
    const unsubscribe = useTemplateStudioStore.subscribe((state, previous) => {
      if (
        state.pendingMirrorRequests === previous.pendingMirrorRequests ||
        state.pendingMirrorRequests.length === 0
      ) {
        return;
      }
      const view = getView() ?? editorView;
      if (view) {
        placeMirrorRequests(view);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [awaitView, editorView, getView, placeMirrorRequests]);

  // Push suggestion decorations into the live editor. This surface is
  // the only decoration writer in the Studio, so empty pushes (after
  // the last accept/dismiss) are safe and required for clearing.
  useExternalSyncEffect(() => {
    if (!editorView) {
      return;
    }
    const meta = setAISuggestionsMeta(
      decorations.map(
        ({
          sourceText: _text,
          offset: _offset,
          previewCallId: _preview,
          ...item
        }) => item,
      ),
    );
    editorView.dispatch(editorView.state.tr.setMeta(meta.key, meta.payload));
  }, [editorView, decorations]);

  useExternalSyncEffect(() => {
    if (!editorView) {
      return;
    }
    const meta = setFocusedSuggestionMeta(focusedId);
    editorView.dispatch(editorView.state.tr.setMeta(meta.key, meta.payload));
  }, [editorView, focusedId]);

  // Clear this thread's decorations when the surface unmounts (leaving
  // the Studio or swapping to a new thread).
  const getViewForCleanup = useLatestCallback(() => getView());
  useMountEffect(() => () => {
    const view = getViewForCleanup();
    if (!view || view.isDestroyed) {
      return;
    }
    const meta = setAISuggestionsMeta([]);
    view.dispatch(view.state.tr.setMeta(meta.key, meta.payload));
  });

  // ---- accept / dismiss -------------------------------------------------------

  const registerAcceptedField = (suggestionId: string) => {
    const meta = fieldMetaMap.get(suggestionId);
    if (!meta) {
      return;
    }
    const exists = useTemplateStudioStore
      .getState()
      .fields.some((field) => field.path === meta.path);
    // A reused path means the field is already configured; don't
    // clobber its settings with the tool's proposal.
    upsertField(
      meta.path,
      exists
        ? {}
        : {
            inputType:
              meta.inputType !== undefined && isInputType(meta.inputType)
                ? meta.inputType
                : "text",
            ...(meta.label === undefined ? {} : { label: meta.label }),
            ...(meta.aiPrompt === undefined ? {} : { aiPrompt: meta.aiPrompt }),
          },
    );
  };

  const applyTargets = (targets: StudioSuggestion[]) => {
    const view = getView();
    if (!view || targets.length === 0) {
      return;
    }
    const result = suggestionChange(view.state.doc, targets);
    // A refused write leaves the suggestions pending; `write` reports it.
    if (result.edits.length > 0 && !write({ edits: result.edits })) {
      return;
    }
    setDecorations((prev) =>
      prev.map((s) => {
        if (result.applied.includes(s.id)) {
          return { ...s, status: "accepted" };
        }
        if (result.stale.includes(s.id)) {
          return { ...s, status: "stale" };
        }
        return s;
      }),
    );
    for (const id of result.applied) {
      registerAcceptedField(id);
      mirrorAcceptHandlers.get(id)?.();
    }
  };

  const acceptOne = (suggestionId: string) => {
    const target = suggestions.find(
      (s) => s.id === suggestionId && s.status === "pending",
    );
    if (target) {
      applyTargets([target]);
    }
  };

  const rejectOne = (suggestionId: string) => {
    setDecorations((prev) =>
      prev.map((s) =>
        s.id === suggestionId &&
        s.status === "pending" &&
        isReviewableStudioSuggestion(s)
          ? { ...s, status: "rejected" }
          : s,
      ),
    );
  };

  const acceptAllPending = () => {
    applyTargets(suggestions.filter((s) => s.status === "pending"));
  };

  const rejectAllPending = () => {
    setDecorations((prev) =>
      prev.map((s) =>
        s.status === "pending" && isReviewableStudioSuggestion(s)
          ? { ...s, status: "rejected" }
          : s,
      ),
    );
  };

  // ---- focus + stepper --------------------------------------------------------

  const focusSuggestion = (suggestionId: string) => {
    setFocusedId(suggestionId);
    const view = getView();
    const target = suggestions.find((s) => s.id === suggestionId);
    if (!view || !target) {
      return;
    }
    const anchor = resolveStudioSuggestions(view.state.doc)(target)?.range;
    if (anchor) {
      scrollEditorToPos(view, anchor.from);
    }
  };
  const orderedPending = useMemo(
    () =>
      suggestions
        .filter((s) => s.status === "pending")
        .toSorted((a, b) => a.range.from - b.range.from),
    [suggestions],
  );
  const focusedPendingIndex = focusedId
    ? orderedPending.findIndex((s) => s.id === focusedId)
    : -1;
  const stepperIndex = focusedPendingIndex === -1 ? 0 : focusedPendingIndex;

  const stepBy = (delta: number) => {
    if (orderedPending.length === 0) {
      return;
    }
    const target = orderedPending.at(
      (stepperIndex + delta + orderedPending.length) % orderedPending.length,
    );
    if (target) {
      focusSuggestion(target.id);
    }
  };

  // Accept/dismiss the focused suggestion and advance to the next pending
  // one (the one after it in document order, else the previous).
  const resolveCurrent = (action: "accept" | "dismiss") => {
    const current = orderedPending.at(stepperIndex);
    if (!current) {
      return;
    }
    const next =
      orderedPending.at(stepperIndex + 1) ??
      (stepperIndex > 0 ? orderedPending.at(stepperIndex - 1) : undefined);
    if (action === "accept") {
      acceptOne(current.id);
    } else {
      rejectOne(current.id);
    }
    if (next) {
      focusSuggestion(next.id);
    } else {
      setFocusedId(null);
    }
  };

  // Arriving suggestions never scroll or steal focus: with progressive
  // placement they land one by one while the input streams, and jumping
  // to each would whip the document around. The editor moves only on an
  // explicit card click or the stepper's prev/next; until then the
  // stepper simply counts up and rests on the first pending suggestion.

  // ---- chat session -----------------------------------------------------------

  const threadRef = useMemo<ChatThreadRef>(
    () => ({ scope: "global", threadId: chatThreadId }),
    [chatThreadId],
  );
  // Shared per-thread send-mode source, same as every other chat
  // surface: the dock's shield shows `useChatAnonymized(threadRef)`, the
  // transport reads `getChatSendMode(threadRef)`, and the anonymization
  // layer highlights the same value — one source, display equals send.
  const anonymized = useChatAnonymized(threadRef);
  const [composerFocused, setComposerFocused] = useState(false);
  const getSendMode = useLatestCallback(() => getChatSendMode(threadRef));

  // No `handleActiveDocxEditToolCall` in the context: the transport
  // never invokes it (the approve path below client-executes the tool),
  // and `getActiveTemplate` already keys the cache as "active-template".
  //
  // `getEditApplyMode` is pinned to a literal "manual" -- never the
  // user's composer-wide edit-mode preference -- because Template Studio
  // has no entity-backed active file for the automatic `suggest_changes`
  // apply to write a version against; `getChatTools` only keeps the
  // client-executed queue variant (which this surface's suggestion stepper
  // depends on) registered when `editApplyMode !== "auto"`. There is no
  // edit-mode selector rendered on
  // this surface (see `ChatComposerDock` below, no `endExtras`), so this
  // is the only place that value is ever decided here.
  const chatThreadContext = {
    allowMissingThread: true,
    getUserContext,
    getSendMode,
    getActiveTemplate: () => getActiveTemplate(),
    getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.manual,
  };
  const { data } = useSuspenseQuery(
    chatThreadOptions({
      activeOrganizationId,
      key: threadRef,
      context: chatThreadContext,
    }),
  );
  const chat = useChatThreadRuntime({
    activeOrganizationId,
    context: chatThreadContext,
    data,
    key: threadRef,
  });

  const {
    activitySession,
    error,
    messages,
    refreshAnswers,
    approvalIdsAwaitedAtOpen,
    browserGate,
    continuePausedTurn,
    resendLatestMessage,
    sendMessage,
    queue,
    stop,
    leave,
    isGenerating,
    alwaysApprovedTools,
    conversationApprovedTools,
    confirmStoredApprovalGrant,
    handleApprove,
    handleAllowInConversation,
    handleDeny,
    handleRequestSecret,
    continueRequestSecret,
    handleConnectConnector,
    continueConnectConnector,
    resolveSecretTarget,
    secretAvailabilityKey,
    handleAskUserSubmit,
    handleAskUserEditAndRerun,
    handleAlwaysAllow,
    handleApproveForRun,
    handleCreateDocumentResolve,
    handleOpenCreateDocumentDraft,
    handleOpenCreatedDocument,
    handleOpenPlaybook,
    createDocumentMattersView,
    addToolResult,
    streamdownComponents,
  } = useChatSession({
    exceptionScope: {
      type: "handler",
      handlerId: "chat-session.template-studio",
    },
    chat,
    timingSurface: "template-studio",
    conversationId: threadRef.threadId,
    getSendMode,
    initialOlderCursor: data.olderCursor,
    playbookPane: "on-request",
    threadRef,
  });
  const { ensureAIAvailable, openIfAIUnavailable } = useAIKeyGate();

  useExternalSyncEffect(() => {
    openIfAIUnavailable();
  }, [openIfAIUnavailable]);

  // Dispatch a scoped preset send queued by the rotate flow: this
  // instance mounts already bound to the fresh thread, so the send
  // lands there. The named tool scope rides the request body and the
  // backend narrows the turn's tools to the suggest-template-fields
  // allowlist. The local ref de-duplicates StrictMode's double
  // effect invocation, which runs before the parent can commit the
  // cleared pending-send state.
  const presetSendDispatchedRef = useRef(false);
  const dispatchPendingPresetSend = useLatestCallback(async () => {
    const request = pendingPresetSend;
    if (request === null || presetSendDispatchedRef.current) {
      return;
    }
    presetSendDispatchedRef.current = true;
    onPendingPresetSendHandled();
    const available = await ensureAIAvailable();
    if (!available) {
      return;
    }
    // This send bypasses the prompt bar's `canSubmitNow` (which
    // normally records the sent snapshot), and after the rotate
    // remount the transport's `getActiveTemplate` can be bound to a
    // previous instance whose ref this one cannot see. Record the
    // snapshot here so the apply path resolves the ops against the
    // same blocks the model receives.
    lastSentSnapshotRef.current =
      editorRef.current?.createAIEditSnapshot() ?? null;
    setPanelOpen(true);
    const message = buildChatTextMessage(request.text);
    if (message.isErr()) {
      notifyUserError(message.error, t("chat.sendErrorMessageEmpty"));
      return;
    }
    activeScopedPresetTurnMessageIdRef.current = message.value.id;
    await sendMessage(message.value, {
      body: { toolScope: SUGGEST_TEMPLATE_FIELDS_TOOL_SCOPE },
    });
  });
  useMountEffect(() => {
    dispatchPendingPresetSend().catch((promptError: unknown) =>
      capturePromptSubmitError(promptError, {
        type: "handler",
        handlerId: "template-chat.preset-send",
      }),
    );
  });

  /**
   * Scoped "Suggest fields" preset submit. For the selection scope
   * the selected text is appended to the preset prompt so the model
   * confines its proposals to that part; the document snapshot still
   * rides along as context for anchoring the edits.
   */
  const submitScopedPreset = (
    preset: AISuggestionPreset,
    scope: PromptBarPresetScope,
  ) => {
    let text = preset.prompt;
    if (scope === "selection") {
      const view = getView();
      const selectionText =
        view !== null && !view.state.selection.empty
          ? view.state.doc
              .textBetween(
                view.state.selection.from,
                view.state.selection.to,
                "\n",
                "\n",
              )
              .trim()
          : "";
      if (selectionText.length > 0) {
        text = `${preset.prompt}\n\n${t("templates.studio.aiScopeSelectionPrompt")}\n${selectionText}`;
      }
    }
    onScopedPresetSend({ text });
  };

  const editorController = useChatEditor({
    placeholder: t("chat.editableFilePlaceholder", { title: fileName }),
    threadRef,
  });

  // ---- tool execution ----------------------------------------------------------

  /**
   * Block text by id for op→spec resolution. The snapshot most
   * recently sent to the model wins (the ops' `find`/scope texts were
   * written against it); a fresh snapshot fills the gaps. Block ids
   * are paraId-derived and stable across snapshots, so ops survive a
   * remount (dev HMR, the rotate flow's suspense retry) that left
   * `lastSentSnapshotRef` empty or bound to another instance.
   */
  const collectOperationBlockTexts = (): Map<string, string> => {
    const blockTextById = new Map<string, string>();
    const freshSnapshot = editorRef.current?.createAIEditSnapshot() ?? null;
    if (freshSnapshot) {
      for (const block of freshSnapshot.blocks) {
        blockTextById.set(block.id, block.text);
      }
    }
    if (lastSentSnapshotRef.current) {
      for (const block of lastSentSnapshotRef.current.blocks) {
        blockTextById.set(block.id, block.text);
      }
    }
    return blockTextById;
  };

  /**
   * Place one operation as in-document suggestions and classify it the
   * way the tool output reports it. `occupiedRanges` is extended in
   * place with the spans this op claims, so a sequence of calls within
   * one pass stays overlap-free.
   */
  const placeOperation = ({
    toolCallId,
    operation,
    index,
    view,
    blockTextById,
    fieldMetaByPath,
    occupiedRanges,
  }: PlaceOperationOptions): OperationPlacementOutcome => {
    const fingerprint = operationFingerprint(operation);
    const { specs, skipped } = buildOperationSpecs({
      operations: [operation],
      startIndex: index,
      blockTextById,
      buildReplaceSpec: (args) =>
        buildSpecForReplace({
          ...args,
          fieldMetaByPath,
          fieldMeta: fieldMetaMap,
        }),
    });
    const skippedReason = skipped.at(0)?.reason;
    if (skippedReason !== undefined) {
      return {
        fingerprint,
        suggestionIds: [],
        result: { queued: false, reason: skippedReason },
      };
    }
    const suggestionIds: string[] = [];
    // The specs are freshly built above; wrap each registerMeta in
    // place so created suggestion ids are recorded for reconciliation.
    for (const spec of specs) {
      const registerMeta = spec.registerMeta;
      spec.registerMeta = (suggestionId: string) => {
        registerMeta?.(suggestionId);
        suggestionIds.push(suggestionId);
      };
    }
    const { suggestions: created, placedSpecIds } = buildReplacementSuggestions(
      view.state.doc,
      specs,
      { occupiedRanges },
    );
    if (placedSpecIds.size === 0) {
      return {
        fingerprint,
        suggestionIds: [],
        result: { queued: false, reason: "missingFind" },
      };
    }
    for (const suggestion of created) {
      occupiedRanges.push(suggestion.range);
    }
    setDecorations((prev) => [
      ...prev,
      ...created.map((item) => ({ ...item, previewCallId: toolCallId })),
    ]);
    return { fingerprint, suggestionIds, result: { queued: true } };
  };

  /** Drop drifted previews, including ones marked stale by an editor change. */
  const removePendingSuggestions = (ids: readonly string[]) => {
    if (ids.length === 0) {
      return;
    }
    const idSet = new Set(ids);
    setDecorations((prev) =>
      prev.filter((suggestion) => !idSet.has(suggestion.id)),
    );
    for (const id of ids) {
      fieldMetaMap.delete(id);
    }
  };

  // Provisional placements per streaming tool call id. The executor
  // pass reconciles each record exactly once and deletes it; denied or
  // abandoned calls are cleaned up by the watcher below.
  const [streamingPlacements] = useState(
    () => new Map<string, StreamingPlacementRecord>(),
  );

  /**
   * Progressive placement: ops land as in-document suggestions while
   * the tool input is still streaming, one per completed array
   * element. Idempotent per tool call — each op index is processed at
   * most once (`outcomes` is contiguous from 0), so delta re-runs and
   * StrictMode double-invocations are no-ops.
   */
  const placeStreamedOperations = useLatestCallback(
    (
      toolCallId: string,
      operations: readonly DocxEditOperation[],
      currentMessages: PersistedChatMessage[],
    ) => {
      const record = streamingPlacements.get(toolCallId) ?? {
        outcomes: new Map<number, OperationPlacementOutcome>(),
      };
      if (operations.length <= record.outcomes.size) {
        return;
      }
      let view = getView();
      if (!view) {
        ensureView();
        view = getView();
      }
      if (!view) {
        // Record nothing; the next input delta retries.
        return;
      }
      streamingPlacements.set(toolCallId, record);
      const blockTextById = collectOperationBlockTexts();
      const fieldMetaByPath = collectSuggestedFieldMeta(currentMessages);
      const occupiedRanges: (typeof suggestions)[number]["range"][] = [];
      for (const suggestion of decorations) {
        if (suggestion.status === "pending") {
          occupiedRanges.push(suggestion.range);
        }
      }
      for (
        let index = record.outcomes.size;
        index < operations.length;
        index += 1
      ) {
        const operation = operations.at(index);
        if (!operation) {
          break;
        }
        record.outcomes.set(
          index,
          placeOperation({
            toolCallId,
            operation,
            index,
            view,
            blockTextById,
            fieldMetaByPath,
            occupiedRanges,
          }),
        );
      }
    },
  );

  /** Drop a tool call's provisional suggestions (denied call). */
  const discardStreamedPlacements = useLatestCallback((toolCallId: string) => {
    const record = streamingPlacements.get(toolCallId);
    if (record) {
      streamingPlacements.delete(toolCallId);
      for (const outcome of record.outcomes.values()) {
        for (const id of outcome.suggestionIds) {
          fieldMetaMap.delete(id);
        }
      }
    }
    setDecorations((prev) =>
      settleStudioPreviews(prev, { id: toolCallId, outcome: "discarded" }),
    );
  });

  // Unlike the executed-id set, this owns only calls currently awaiting a
  // view. Removing an id cancels placement if that view resolves after Stop.
  const [waitingForView] = useState(() => new Set<string>());

  // Watch the latest assistant message for streaming apply-tool input
  // and surface completed ops immediately; placements for calls that
  // end denied are discarded. The runtime calls back with each change it
  // publishes, so the placements go out with the messages that carry them.
  const placeFromLatestMessage = useLatestCallback(() => {
    const snapshot = chat.getSnapshot();
    const current = snapshot.messages;
    const [message] = projectCanonicalChatUIMessages(current.slice(-1));
    const active = new Set<string>();
    for (const part of message?.role === "assistant" ? message.parts : []) {
      if (
        part.type !== "tool-call" ||
        part.name !== SUGGEST_CHANGES_TOOL_NAME
      ) {
        continue;
      }
      if (isDeclinedChatToolCall(part)) {
        continue;
      }
      const operations = streamedStudioOperations(
        snapshot,
        part,
        waitingForView.has(part.id),
      );
      if (operations === null) {
        continue;
      }
      active.add(part.id);
      if (operations.length > 0) {
        placeStreamedOperations(part.id, operations, current);
      }
    }
    // A turn can stop or be replaced without a final tool input.
    for (const id of waitingForView) {
      if (!active.has(id)) {
        waitingForView.delete(id);
      }
    }
    for (const id of streamingPlacements.keys()) {
      if (!active.has(id)) {
        discardStreamedPlacements(id);
      }
    }
  });
  useExternalSyncEffect(
    () => chat.subscribe(placeFromLatestMessage),
    [chat, placeFromLatestMessage],
  );

  /**
   * Client executor for `suggest_changes`: convert the parsed operations
   * into in-document AISuggestions anchored via positional text, and
   * report queued/skipped ids back to the model. Reconciles with the
   * streaming pass exactly once: outcomes whose op matches the finalized
   * input are reused (no duplicate suggestions); drifted provisional
   * suggestions are removed and their ops re-placed.
   */
  const placeSuggestChangesBatch = ({
    batch,
    toolCallId,
    view,
  }: {
    batch: FolioDocumentOperationBatch;
    toolCallId: string;
    view: EditorView | null;
  }): FolioDocumentOperationResult => {
    const record = streamingPlacements.get(toolCallId);

    if (!view) {
      discardStreamedPlacements(toolCallId);
      const skipped = batch.operations.map(({ id }) => ({
        id,
        reason: "documentNotEditable" as const,
      }));
      return {
        version: batch.version,
        status: "rejected",
        applied: [],
        skipped,
        issues: getFolioDocumentOperationIssues(batch.operations, skipped),
        receipts: [],
        undoHandle: null,
      };
    }

    const operations = batch.operations.map(toTemplateEditOperation);

    // Pass 1: match provisional outcomes against the finalized ops;
    // drifted suggestions are removed first so their spans free up
    // for re-placement.
    const reusable = new Map<number, OperationPlacementOutcome>();
    const driftedIds = new Set<string>();
    if (record) {
      for (const [index, prior] of record.outcomes) {
        const operation = operations.at(index);
        if (
          operation !== undefined &&
          operation !== null &&
          prior.fingerprint === operationFingerprint(operation)
        ) {
          reusable.set(index, prior);
          continue;
        }
        for (const id of prior.suggestionIds) {
          driftedIds.add(id);
        }
      }
    }
    if (driftedIds.size > 0) {
      removePendingSuggestions([...driftedIds]);
    }

    const blockTextById = collectOperationBlockTexts();
    const fieldMetaByPath = collectSuggestedFieldMeta(messages);
    const occupiedRanges: (typeof suggestions)[number]["range"][] = [];
    for (const suggestion of decorations) {
      if (suggestion.status === "pending" && !driftedIds.has(suggestion.id)) {
        occupiedRanges.push(suggestion.range);
      }
    }

    const queued: { id: string }[] = [];
    const skipped: FolioAIEditSkippedOperation[] = [];
    for (const [index, parsed] of batch.operations.entries()) {
      const operation = operations.at(index) ?? null;
      if (operation === null) {
        skipped.push({ id: parsed.id, reason: "unsupportedBlock" });
        continue;
      }
      const outcome =
        reusable.get(index) ??
        placeOperation({
          toolCallId,
          operation,
          index,
          view,
          blockTextById,
          fieldMetaByPath,
          occupiedRanges,
        });
      if (outcome.result.queued) {
        queued.push({ id: parsed.id });
      } else {
        skipped.push({ id: parsed.id, reason: outcome.result.reason });
      }
    }

    return {
      version: batch.version,
      status: "queued",
      applied: [],
      queued,
      skipped,
      issues: getFolioDocumentOperationIssues(batch.operations, skipped),
      receipts: getFolioDocumentOperationReceipts(batch.operations, queued),
      undoHandle: null,
    };
  };

  /**
   * One bridge per tool call: the executor hands the parsed batch to
   * `placeSuggestChangesBatch`, which needs the call id to reconcile the
   * streamed placements. `snapshot()` is the snapshot the model was shown,
   * so folio stamps preconditions against the text the model read. The
   * Studio has no comment or tracked-change surface, so those members are
   * inert.
   */
  const createStudioBridge = ({
    toolCallId,
    view,
  }: {
    toolCallId: string;
    view: EditorView | null;
  }): FolioAgentBridge => ({
    // With no snapshot there is nothing to stamp preconditions from; the
    // apply below then reports every operation as `documentNotEditable`
    // (the view is null whenever the snapshot is).
    snapshot: () =>
      lastSentSnapshotRef.current ??
      editorRef.current?.createAIEditSnapshot() ??
      EMPTY_EDIT_SNAPSHOT,
    applyDocumentOperations: (batch) =>
      placeSuggestChangesBatch({ batch, toolCallId, view }),
    getComments: () => [],
    getChanges: () => [],
    replyToComment: () => false,
    resolveComment: () => false,
  });

  // `suggest_changes` never reaches the approval flow (it is auto-run and
  // queue-only); every other tool approves through the shared handler.
  const handleApproveForTemplate = useLatestCallback(
    async (approvalId: string, toolName: ApprovalToolName) => {
      await handleApprove(approvalId, toolName);
    },
  );

  // Auto-run watcher for the queue-only `suggest_changes` tool. The tool
  // is `needsApproval: false`, so it arrives as an `input-complete` client
  // tool call with no approval click to gate it; without this the turn
  // would stall forever waiting on a result. This effect client-executes
  // each unresolved call once (placing the ops as in-document suggestions
  // through the Studio bridge) and answers it with `addToolResult`,
  // mirroring the file overlay's watcher. Tracks dispatched `toolCallId`s
  // in a ref so a re-render can't double-run one, and caches each call's
  // output so a retry re-sends it instead of placing the ops twice. The
  // scoped-preset continuation options ride the result the same way the
  // approval path threaded them, so a "Suggest fields" preset that emits
  // edits keeps its suggest-template-fields tool allowlist on the follow-up.
  const executedActiveDocxEditToolCallIdsRef = useRef<Set<string> | null>(null);
  executedActiveDocxEditToolCallIdsRef.current ??= new Set<string>();
  const suggestChangesOutputCacheRef = useRef<Map<
    string,
    FolioToolCallResultFor<typeof SUGGEST_CHANGES_TOOL_NAME>
  > | null>(null);
  suggestChangesOutputCacheRef.current ??= new Map();
  const resolveStudioToolOutput = useLatestCallback(
    async (
      part: Extract<
        UnresolvedFolioAgentDocToolCallPart,
        { name: typeof SUGGEST_CHANGES_TOOL_NAME }
      >,
    ) => {
      const outputCache = suggestChangesOutputCacheRef.current;
      const cached = outputCache?.get(part.id);
      if (cached !== undefined) {
        return cached;
      }
      // awaitView also resolves an existing view. Recheck ownership after
      // it resolves, since Stop or a replacement turn can retire this call.
      waitingForView.add(part.id);
      const view = await awaitView();
      if (!waitingForView.delete(part.id)) {
        return undefined;
      }
      const output =
        docxReviewScopeError(part.input) ??
        executeFolioToolCall(
          SUGGEST_CHANGES_TOOL_NAME,
          part.input,
          createStudioBridge({ toolCallId: part.id, view }),
          STUDIO_TOOL_OPTIONS,
        );
      if (output.ok) {
        streamingPlacements.delete(part.id);
        setDecorations((prev) =>
          settleStudioPreviews(prev, { id: part.id, outcome: "validated" }),
        );
      } else {
        discardStreamedPlacements(part.id);
      }
      outputCache?.set(part.id, output);
      return output;
    },
  );
  const runActiveDocxEditToolCall = useLatestCallback(
    async (part: UnresolvedFolioAgentDocToolCallPart) => {
      const latestUserMessageId = getLatestUserMessageId(messages);
      const scopedContinuationOptions =
        latestUserMessageId === activeScopedPresetTurnMessageIdRef.current
          ? { body: { toolScope: SUGGEST_TEMPLATE_FIELDS_TOOL_SCOPE } }
          : undefined;
      if (part.name !== SUGGEST_CHANGES_TOOL_NAME) {
        // Only `suggest_changes` is registered on this surface; nothing
        // else has an executor here.
        await addToolResult(
          {
            output: {
              ok: false,
              error: "This tool is not available in the template studio.",
            },
            tool: part.name,
            toolCallId: part.id,
          },
          scopedContinuationOptions,
        );
        return;
      }
      try {
        const output = await resolveStudioToolOutput(part);
        if (output === undefined) {
          return;
        }
        await addToolResult(
          { output, tool: SUGGEST_CHANGES_TOOL_NAME, toolCallId: part.id },
          scopedContinuationOptions,
        );
      } catch (toolCallError) {
        waitingForView.delete(part.id);
        discardStreamedPlacements(part.id);
        // Allow a retry on a later render of the same unresolved part.
        executedActiveDocxEditToolCallIdsRef.current?.delete(part.id);
        getAnalytics().captureError(toolCallError, {
          fingerprintKey: "TemplateStudioChatInner:toolCallError",
          scope: {
            type: "handler",
            handlerId: "TemplateStudioChatInner:toolCallError",
          },
        });
        try {
          await addToolResult(
            {
              output: {
                ok: false,
                error:
                  toolCallError instanceof Error
                    ? toolCallError.message
                    : String(toolCallError),
              },
              tool: SUGGEST_CHANGES_TOOL_NAME,
              toolCallId: part.id,
            },
            scopedContinuationOptions,
          );
        } catch (reportError) {
          getAnalytics().captureError(reportError, {
            fingerprintKey: "TemplateStudioChatInner:reportError",
            scope: {
              type: "handler",
              handlerId: "TemplateStudioChatInner:reportError",
            },
          });
        }
      }
    },
  );
  useExternalSyncEffect(() => {
    const message = messages.at(-1);
    if (
      chat.getSnapshot().turnAbandoned ||
      !message ||
      message.role !== "assistant"
    ) {
      return;
    }

    const executedIds = executedActiveDocxEditToolCallIdsRef.current;
    if (!executedIds) {
      return;
    }

    const partsToRun = selectUnresolvedFolioAgentDocToolCallParts(
      message.parts,
      executedIds,
    );
    for (const part of partsToRun) {
      executedIds.add(part.id);
      detached(
        runActiveDocxEditToolCall(part),
        "template-studio-chat.run-suggest-changes-tool-call",
      );
    }
  }, [chat, messages, runActiveDocxEditToolCall]);

  const canSubmitWithCurrentSnapshot = useLatestCallback(() => {
    const snapshot = editorRef.current?.createAIEditSnapshot() ?? null;
    if (snapshot) {
      lastSentSnapshotRef.current = snapshot;
      return true;
    }
    lastSentSnapshotRef.current = null;
    setEditorReady(false);
    return false;
  });

  // ---- render -------------------------------------------------------------------

  const threadScrollRef = useRef<HTMLDivElement>(null);
  const hasMessages = messages.length > 0;
  const hasThreadContent = hasMessages || error !== undefined;
  const lastMessageId = messages.at(-1)?.id ?? null;
  // Auto-open the thread panel as soon as the first message lands so users see
  // streaming without having to click the chevron. Adjust-state-during-render on
  // the hasThreadContent transition (not every render) so the user can still
  // close the panel afterwards while content is present.
  // Seeded false (not hasThreadContent) so mounting with an already-hydrated
  // chat counts as a transition and auto-opens, matching the former effect.
  const [prevHasThreadContent, setPrevHasThreadContent] = useState(false);
  if (hasThreadContent !== prevHasThreadContent) {
    setPrevHasThreadContent(hasThreadContent);
    if (hasThreadContent) {
      setPanelOpen(true);
    }
  }
  // Escape collapses the open thread card (typically pressed while the
  // composer is focused). Window-level listener gated on `panelOpen`,
  // same idiom as the file-chat overlay; the card reopens automatically
  // on the next send.
  useExternalSyncEffect(() => {
    if (!panelOpen) {
      return undefined;
    }
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPanelOpen(false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
  }, [panelOpen]);
  // Dock new-chat handler: abort any live stream first — the rotation
  // remount only swaps the surface, while the old Chat instance would
  // keep streaming inside the query cache.
  const startNewThread = () => {
    leave();
    setPanelOpen(false);
    onNewThread();
  };
  useLayoutSyncEffect(() => {
    const scrollElement = threadScrollRef.current;
    if (!scrollElement) {
      return;
    }
    scrollElement.scrollTo({
      behavior: "instant",
      top: scrollElement.scrollHeight,
    });
  }, [isGenerating, lastMessageId]);

  const pendingCount = orderedPending.length;
  const threadVisible = panelOpen && hasThreadContent;

  async function handlePromptSubmit({
    prompt,
    files,
  }: {
    prompt: string;
    files: ChatInputDraft["files"];
  }): Promise<ChatSendOutcome> {
    // ensureAIAvailable is a real round-trip; a concurrent "new chat"
    // rotation can swap the active thread while it is in flight. This
    // instance (keyed by chatThreadId) still targets its own thread,
    // so bail if the active thread moved rather than deliver the send
    // to a thread the user has already left.
    const submittingThreadId = chatThreadId;
    const sent = await Result.tryPromise(async () => {
      if (!(await ensureAIAvailable())) {
        return CHAT_SEND_KEPT;
      }
      const currentThreadId = queryClient.getQueryData(
        templateChatThreadOptions({
          activeOrganizationId,
          key: { templateId, userId: user.id },
        }).queryKey,
      );
      if (currentThreadId !== submittingThreadId) {
        return CHAT_SEND_KEPT;
      }
      // Always pop the thread open on send, even if the user
      // minimised it earlier.
      setPanelOpen(true);
      // The typed composer submit carries any (+) attachments
      // (reference docs to lift clauses from); the scoped-preset
      // path below stays text-only.
      const message = await buildChatRequestMessage({
        files,
        html: prompt,
      });
      if (message.isErr()) {
        notifyUserError(message.error, t("chat.sendErrorMessageEmpty"));
        return CHAT_SEND_KEPT;
      }
      return await sendMessage(message.value);
    });
    if (Result.isError(sent)) {
      capturePromptSubmitError(sent.error, {
        type: "handler",
        handlerId: "template-chat.prompt-send",
      });
      return CHAT_SEND_KEPT;
    }
    return sent.value;
  }

  // Bailed out of the React Compiler (scripts/react-compiler-bailouts.json),
  // so the provider values are memoized by hand: a new object per render
  // would re-render every consumer whenever this component renders.
  const chatMatters = useMemo(
    () => ({ createDocumentMattersView }),
    [createDocumentMattersView],
  );
  const chatApproval = useMemo(
    () => ({
      activeOrganizationId,
      approvalIdsAwaitedAtOpen,
      browserGate,
      alwaysApprovedTools,
      conversationApprovedTools,
      confirmStoredApprovalGrant,
      handleAllowInConversation,
      handleAlwaysAllow,
      handleApprove: handleApproveForTemplate,
      handleDeny,
      handleApproveForRun,
      handleRequestSecret,
      continueRequestSecret,
      handleConnectConnector,
      continueConnectConnector,
      resolveSecretTarget,
      secretAvailabilityKey,
    }),
    [
      activeOrganizationId,
      approvalIdsAwaitedAtOpen,
      browserGate,
      alwaysApprovedTools,
      conversationApprovedTools,
      confirmStoredApprovalGrant,
      handleAllowInConversation,
      handleAlwaysAllow,
      handleApproveForTemplate,
      handleDeny,
      handleApproveForRun,
      handleRequestSecret,
      continueRequestSecret,
      handleConnectConnector,
      continueConnectConnector,
      resolveSecretTarget,
      secretAvailabilityKey,
    ],
  );
  return (
    <ChatMattersContext value={chatMatters}>
      <ChatApprovalContext value={chatApproval}>
        {threadVisible && (
          <ChatThreadCard
            onCollapse={() => setPanelOpen(false)}
            persistedThread={data.threadExists ? threadRef : null}
            scrollRef={threadScrollRef}
          >
            <ChatThreadMessages
              textDensity="compact"
              activitySession={activitySession}
              onAnswerEdited={refreshAnswers}
              answerRewriteAvailability={
                data.usedAnonymization ? "anonymized" : "available"
              }
              error={error}
              isGenerating={isGenerating}
              messages={messages}
              onAskUserEditAndRerun={handleAskUserEditAndRerun}
              onAskUserSubmit={handleAskUserSubmit}
              onCreateDocumentResolve={handleCreateDocumentResolve}
              onOpenCreateDocumentDraft={handleOpenCreateDocumentDraft}
              onOpenCreatedDocument={handleOpenCreatedDocument}
              onOpenPlaybook={handleOpenPlaybook}
              onContinuePausedTurn={continuePausedTurn}
              onResend={resendLatestMessage}
              queue={queue}
              showToolCallDetails={showToolCallDetails}
              streamdownComponents={streamdownComponents}
            />
            {suggestions.length > 0 && (
              <div className="flex flex-col gap-2">
                {pendingCount > 1 && (
                  <div className="flex items-center gap-1.5">
                    <Button
                      className="rounded-md"
                      onClick={acceptAllPending}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {t("chat.acceptAllCount", {
                        count: String(pendingCount),
                      })}
                    </Button>
                    <Button
                      className="rounded-md"
                      onClick={rejectAllPending}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {t("docxReview.rejectAll")}
                    </Button>
                  </div>
                )}
                {suggestions.map((suggestion) => (
                  <SuggestionCard
                    focused={focusedId === suggestion.id}
                    key={suggestion.id}
                    onAccept={acceptOne}
                    onFocus={focusSuggestion}
                    onReject={rejectOne}
                    showAcceptUI
                    suggestion={suggestion}
                  />
                ))}
              </div>
            )}
          </ChatThreadCard>
        )}

        {!threadVisible && pendingCount > 0 && (
          <SuggestionStepper
            index={stepperIndex}
            onAccept={() => resolveCurrent("accept")}
            onDismiss={() => resolveCurrent("dismiss")}
            onStep={stepBy}
            total={pendingCount}
          />
        )}

        <ChatAnonymizationLayer
          editor={editorController.editor}
          enabled={anonymized}
          focused={composerFocused}
          ownerKey={getChatThreadKey(threadRef)}
          workspaceId={threadRef.threadId}
        />
        <PromptBar
          anonymized={anonymized}
          attachmentsEnabled
          canSubmitNow={canSubmitWithCurrentSnapshot}
          context={{ activeOrganizationId, threadRef }}
          editorController={editorController}
          // The Studio pins its model and runs on stella: its turns place
          // fields through this page's editor bridge.
          models={null}
          emptyPlaceholder={
            <span
              className={cn(
                "text-foreground-ghost flex min-w-0 items-center gap-1.5",
                COMPOSER_TEXT_CLASS,
              )}
            >
              <span className="shrink-0">
                {t("chat.editableFilePlaceholderAction")}
              </span>
              <TruncatedText
                className="text-foreground-label max-w-64"
                render={<BidiText as="span" />}
              >
                {fileName}
              </TruncatedText>
            </span>
          }
          layout="floating"
          onFocusChange={setComposerFocused}
          onStop={() => {
            stop();
          }}
          onSubmit={handlePromptSubmit}
          pendingCount={pendingCount}
          presetScopeChooser={{
            appliesTo: (preset) => preset.id === SUGGEST_FIELDS_PRESET_ID,
            shouldAskForScope: () =>
              useTemplateStudioStore.getState().ui.hasSelection,
            question: t("templates.studio.aiScopeQuestion"),
            selectionLabel: t("templates.studio.aiScopeSelection"),
            documentLabel: t("templates.studio.aiScopeDocument"),
            onSubmit: submitScopedPreset,
          }}
          presets={[
            {
              id: SUGGEST_FIELDS_PRESET_ID,
              label: t("templates.studio.aiSuggest"),
              prompt: t("templates.studio.aiPresetPrompt"),
              mode: "edit",
            },
          ]}
          onNewThread={hasMessages ? startNewThread : null}
          queueWhileGenerating
          sendDisabledReason={editorReady ? undefined : "editor-loading"}
          skillChat={{
            document: { kind: CHAT_SKILL_DOCUMENT.template },
            // Pinned like the transport's `getEditApplyMode`.
            editApplyMode: CHAT_EDIT_APPLY_MODE.manual,
            runTarget: CHAT_CLOUD_RUN_TARGET,
            threadRef,
            webSearch: {
              available: data.webSearchAvailable,
              enabled: data.webSearchEnabled,
            },
          }}
          skillsOrganizationId={activeOrganizationId}
          status={isGenerating ? "generating" : "idle"}
          threadHasMessages={hasMessages}
          dock={
            <ChatComposerDock
              data={data}
              models={null}
              onNewThread={hasMessages ? startNewThread : null}
              status="ready"
              threadRef={threadRef}
            />
          }
        />
      </ChatApprovalContext>
    </ChatMattersContext>
  );
};

// ---------------------------------------------------------------------------
// Progressive (streamed) placement types
// ---------------------------------------------------------------------------

type SkippedOperationReason = FolioAIEditSkipReason;

/** Same options the API registered the Studio's `suggest_changes` with. */
const STUDIO_TOOL_OPTIONS: FolioAgentToolOptions = {
  suggestChanges:
    DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE[
      DOCX_SUGGESTION_SURFACE.templateStudio
    ],
};

/** Result of placing one operation, in tool-output terms. */
type OperationPlacementOutcome = {
  /** Fingerprint of the operation this outcome was computed for; the
   *  reconcile pass reuses the outcome only when the finalized op
   *  still matches it. */
  fingerprint: string;
  /** In-document suggestion ids the op produced (empty when skipped). */
  suggestionIds: string[];
  result: { queued: true } | { queued: false; reason: SkippedOperationReason };
};

/** Provisional placements for one streaming tool call, keyed by op
 *  index (contiguous from 0; the map's size is the next index). */
type StreamingPlacementRecord = {
  outcomes: Map<number, OperationPlacementOutcome>;
};

type PlaceOperationOptions = {
  toolCallId: string;
  operation: DocxEditOperation;
  /** Index within the full tool input (drives the reported op id). */
  index: number;
  view: EditorView;
  blockTextById: ReadonlyMap<string, string>;
  fieldMetaByPath: Map<string, SuggestedFieldMeta>;
  /** Spans already claimed; extended in place with new placements. */
  occupiedRanges: { from: number; to: number }[];
};

// ---------------------------------------------------------------------------
// Tool-operation → spec helpers
// ---------------------------------------------------------------------------

type SuggestedTemplateFieldOutput = {
  fieldPath: string;
  inputType?: string | null | undefined;
  label?: string | null | undefined;
  aiPrompt?: string | null | undefined;
};

type SuggestedTemplateFieldsToolOutput = {
  suggestions: SuggestedTemplateFieldOutput[];
};

const getLatestUserMessageId = (
  messages: readonly PersistedChatMessage[],
): string | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages.at(index);
    if (message?.role === "user") {
      return message.id;
    }
  }

  return null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isNullableString = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === "string";

const isSuggestedTemplateFieldOutput = (
  value: unknown,
): value is SuggestedTemplateFieldOutput => {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value["fieldPath"] === "string" &&
    isNullableString(value["inputType"]) &&
    isNullableString(value["label"]) &&
    isNullableString(value["aiPrompt"])
  );
};

const isSuggestedTemplateFieldsToolOutput = (
  value: unknown,
): value is SuggestedTemplateFieldsToolOutput => {
  if (!isRecord(value) || !Array.isArray(value["suggestions"])) {
    return false;
  }
  return value["suggestions"].every(isSuggestedTemplateFieldOutput);
};

/**
 * Field metadata by path, joined from every `suggest_template_fields`
 * output in the thread (later outputs win). Lets a
 * `suggest_changes` replacement whose `replace` is a
 * `{{field.path}}` marker recover the proposed input type / AI prompt.
 */
const collectSuggestedFieldMeta = (
  messages: PersistedChatMessage[],
): Map<string, SuggestedFieldMeta> => {
  const byPath = new Map<string, SuggestedFieldMeta>();
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const part of message.parts) {
      if (
        part.type !== "tool-call" ||
        part.name !== "suggest_template_fields" ||
        part.state !== "complete" ||
        part.output === undefined
      ) {
        continue;
      }
      if (!isSuggestedTemplateFieldsToolOutput(part.output)) {
        continue;
      }
      for (const suggested of part.output.suggestions) {
        byPath.set(suggested.fieldPath, {
          path: suggested.fieldPath,
          inputType: suggested.inputType ?? undefined,
          label: suggested.label ?? undefined,
          aiPrompt: suggested.aiPrompt ?? undefined,
        });
      }
    }
  }
  return byPath;
};

type BuildSpecForReplaceOptions = BuildReplaceSpecArgs & {
  fieldMetaByPath: Map<string, SuggestedFieldMeta>;
  /** Sink for per-suggestion field metadata, consumed on accept. */
  fieldMeta: Map<string, SuggestedFieldMeta>;
};

/**
 * One replacement spec. When the replacement is a single `{{path}}`
 * marker, the spec carries the field-proposal display badges
 * (valueKind + who fills it) and registers metadata so accepting the
 * suggestion also registers the field in the Studio session.
 */
const buildSpecForReplace = ({
  id,
  find,
  replace,
  scopeText,
  comment,
  area,
  fieldMetaByPath,
  fieldMeta,
}: BuildSpecForReplaceOptions): ReplacementSpec => {
  const path = extractFieldMarkerPath(replace);
  if (path === null) {
    return {
      id,
      literalText: find,
      suggestedText: replace,
      topic: comment ?? area,
      rationale: comment ?? "",
      ...(scopeText === undefined ? {} : { scopeText }),
    };
  }

  const meta = fieldMetaByPath.get(path) ?? { path };
  const inputType =
    meta.inputType !== undefined && isInputType(meta.inputType)
      ? meta.inputType
      : "text";
  return {
    id,
    literalText: find,
    suggestedText: replace,
    topic: path,
    rationale: path,
    ...(scopeText === undefined ? {} : { scopeText }),
    display: {
      valueKind: inputTypeValueKind(inputType),
      filledBy: filledByForFieldMeta(meta),
    },
    registerMeta: (suggestionId) => {
      fieldMeta.set(suggestionId, meta);
    },
  };
};
