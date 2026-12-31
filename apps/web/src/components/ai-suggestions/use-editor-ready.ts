import type { RefObject } from "react";

import { useKeyedState, useLatestCallback } from "@stll/ui/effects";
import { createObservedSystem, useObservedValue } from "@stll/ui/effects-dom";

const RETRY_MS = 80;
/** The send is not held forever: it reads the text again when it goes. */
const GIVE_UP_MS = 3000;

type EditorText = {
  createAIEditSnapshot: () => object | null;
  ensureEditorView: (options: { focus: false }) => void;
};

type EditorReadyOptions = {
  /** Another key starts a new wait. */
  documentKey: string | undefined;
  editorRef: RefObject<EditorText | null> | undefined;
};

/**
 * Whether the editor has text that can be read, and a way to wait for it
 * again. It does not say which document the text is of. A message sent before
 * then would reach the model without any.
 *
 * Reading the text can make the editor build its view, which updates the
 * editor, so it is asked once the chat has rendered and never while it
 * renders. An editor that is already there answers before the first paint: a
 * chat that opens over it, or comes back to it, does not show its send button
 * as waiting.
 */
export const useEditorReady = ({
  documentKey,
  editorRef,
}: EditorReadyOptions) => {
  // Each wait is a system of its own, so an answer to an earlier wait does not
  // count for this one.
  const [wait, setWait] = useKeyedState(documentKey, createObservedSystem);
  const editorReady = useObservedValue(
    editorRef === undefined ? null : wait,
    (_wait, emit: (ready: boolean) => void) => {
      const timers: { next?: number; retry?: number; giveUp?: number } = {};
      const settle = () => {
        window.clearTimeout(timers.next);
        window.clearInterval(timers.retry);
        window.clearTimeout(timers.giveUp);
      };
      const finish = () => {
        settle();
        emit(true);
      };
      const isReadable = () => {
        editorRef?.current?.ensureEditorView({ focus: false });
        return Boolean(editorRef?.current?.createAIEditSnapshot());
      };
      if (isReadable()) {
        emit(true);
        return settle;
      }
      const ask = () => {
        if (isReadable()) {
          finish();
        }
      };
      timers.next = window.setTimeout(ask, 0);
      timers.retry = window.setInterval(ask, RETRY_MS);
      timers.giveUp = window.setTimeout(finish, GIVE_UP_MS);
      return settle;
    },
    [editorRef],
    false,
  );
  const waitAgain = useLatestCallback(() => {
    setWait(createObservedSystem());
  });
  return { editorReady, waitAgain };
};
