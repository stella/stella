import type { RefObject } from "react";

import type { QueryClient } from "@tanstack/react-query";

import { captureDocxEditor } from "@/components/docx/capture-docx-editor";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";

type CaptureApprovedDocumentOptions<TEditor> = {
  editorRef: RefObject<TEditor | null> | undefined;
  /** Whether the person is still where they approved the change. */
  isPlaceCurrent: () => boolean;
};

/**
 * The document a change is approved in, to be read again after each wait:
 * - `shown`: it is still on screen, in this editor.
 * - `reloaded`: the person is still there, but another editor shows it.
 * - `left`: the person went to another document or chat.
 */
export const captureApprovedDocument = <
  TEditor extends { getEditor: () => object | null },
>({
  editorRef,
  isPlaceCurrent,
}: CaptureApprovedDocumentOptions<TEditor>) => {
  const getApproved = editorRef ? captureDocxEditor(editorRef) : () => null;
  // While the page still loads there is no editor to tell apart; the place
  // names the document then.
  const hadEditor = getApproved() !== null;
  return () => {
    if (!isPlaceCurrent()) {
      return { type: "left" } as const;
    }
    const editor = hadEditor ? getApproved() : (editorRef?.current ?? null);
    return hadEditor && editor === null
      ? ({ type: "reloaded" } as const)
      : ({ type: "shown", editor } as const);
  };
};

/**
 * How an attempt to make an approved change ended:
 * - `made`: the approval went through, and the change with it.
 * - `kept`: the approval stays open; the person was told why.
 * - `left`: the person went elsewhere before the document was open.
 */
type AttemptOutcome = "made" | "kept" | "left";

/**
 * The approvals whose change is being made or was made, by approval. They
 * outlive the chat's view, which the person may leave and open again.
 */
const changes = new WeakMap<
  QueryClient,
  Map<string, Promise<AttemptOutcome>>
>();

type ApprovedDocumentChange<Opened> = {
  /** Names the approval among all chats. */
  approvalKey: string;
  queryClient: QueryClient;
  /** Opens the document, or says why the approval is kept for later. */
  open: () => Promise<
    { type: "opened"; document: Opened } | { type: "kept" } | { type: "left" }
  >;
  approve: () => Promise<ChatAnswerDelivery>;
  /** Makes the change, once and only after the approval went through. */
  change: (opened: Opened) => Promise<void>;
};

/**
 * Makes the change a person approved at most once. Another approval of it
 * joins the first; one that did not go through may be given again. One given
 * after the person came back stands for itself, not for the visit they left.
 */
export const makeApprovedChange = async <Opened>({
  approvalKey,
  approve,
  change,
  open,
  queryClient,
}: ApprovedDocumentChange<Opened>): Promise<void> => {
  const known =
    changes.get(queryClient) ?? new Map<string, Promise<AttemptOutcome>>();
  changes.set(queryClient, known);
  for (
    let running = known.get(approvalKey);
    running !== undefined;
    running = known.get(approvalKey)
  ) {
    if ((await running) !== "left") {
      return;
    }
  }
  const make = async (): Promise<AttemptOutcome> => {
    let isApproved = false;
    try {
      const opened = await open();
      if (opened.type !== "opened") {
        return opened.type;
      }
      isApproved = (await approve()) === "sent";
      if (!isApproved) {
        return "kept";
      }
      await change(opened.document);
      return "made";
    } finally {
      if (!isApproved) {
        known.delete(approvalKey);
      }
    }
  };
  const made = make();
  known.set(approvalKey, made);
  await made;
};
