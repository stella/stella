import {
  asWrittenGetsPast,
  attachmentsSendable,
  readyFiles,
} from "./chat-attachments";
import type {
  ChatAttachment,
  ChatDraft,
  DraftSendMode,
  SendRefusal,
} from "./chat-attachments";

export type ComposerDraft = {
  readonly text: string;
  readonly attachments: readonly ChatAttachment[];
  readonly refusal?: SendRefusal | undefined;
};

export type Composer = {
  readonly active: ComposerDraft;
  readonly importing: boolean;
  readonly pending: readonly ComposerDraft[];
};

/** Hands a draft back, always with why, which the composer says. */
export type ReturnDraft = (reason: SendRefusal) => void;

export const DRAFT_TAKEN = "taken";

/** What became of a draft at once: taken, or why it stays in the box. */
export type DraftTake = typeof DRAFT_TAKEN | SendRefusal;

export type TakeDraft = (
  draft: ChatDraft,
  onRefused: ReturnDraft,
  mode: DraftSendMode,
) => DraftTake;

export const canSubmit = ({ active, importing }: Composer, canChange = true) =>
  canChange &&
  !importing &&
  (active.text.trim() !== "" || active.attachments.length > 0) &&
  attachmentsSendable(active.attachments);

/** One instance per open thread. The greeting, message list and reloads all
 * use the same owner. Even an empty input may have dictation or a picker in
 * progress, so a late refusal always waits for an explicit edit. */
export function createComposerDrafts(
  text = "",
  waiting: readonly string[] = [],
  returnDraft?: (draft: ComposerDraft) => void,
) {
  let state: Composer = {
    active: { text, attachments: [] },
    pending: waiting.map((message) => ({ text: message, attachments: [] })),
    importing: false,
  };
  const listeners = new Set<() => void>();
  const update = (
    active: ComposerDraft,
    pending = state.pending,
    importing = state.importing,
  ) => {
    state = { active, pending, importing };
    for (const listener of listeners) {
      listener();
    }
  };
  const keep = (draft: ComposerDraft) => {
    update(state.active, [...state.pending, draft]);
  };
  return {
    read: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    importFiles: async (pick: () => Promise<void>) => {
      if (state.importing) {
        return;
      }
      update(state.active, state.pending, true);
      try {
        await pick();
      } finally {
        update(state.active, state.pending, false);
      }
    },
    setText: (next: string) => {
      if (next !== state.active.text) {
        update({ text: next, attachments: state.active.attachments });
      }
    },
    setFiles: (attachments: readonly ChatAttachment[]) => {
      const current = state.active.attachments;
      if (
        attachments.length !== current.length ||
        attachments.some((file, index) => file !== current[index])
      ) {
        update({ text: state.active.text, attachments });
      }
    },
    receiveShare: (incoming: Pick<ComposerDraft, "text" | "attachments">) => {
      if (incoming.text === "" && incoming.attachments.length === 0) {
        return;
      }
      if (state.active.text === "" && state.active.attachments.length === 0) {
        update(incoming);
      } else {
        keep(incoming);
      }
    },
    keep,
    handBack: (message: string) => {
      (returnDraft ?? keep)({ text: message, attachments: [] });
    },
    edit: (draft: ComposerDraft) => {
      const { active, pending } = state;
      if (pending.at(0) !== draft || state.importing) {
        return;
      }
      const rest = pending.slice(1);
      if (active.text !== "" || active.attachments.length > 0) {
        rest.push(active);
      }
      update(draft, rest);
    },
    submit: (draft: ComposerDraft, take: TakeDraft, mode: DraftSendMode) => {
      if (
        draft !== state.active ||
        (mode === "as-written" && !asWrittenGetsPast(draft.refusal)) ||
        !canSubmit(state)
      ) {
        return false;
      }
      const outcome = take(
        { text: draft.text.trim(), files: readyFiles(draft.attachments) },
        (refusal) => {
          (returnDraft ?? keep)({ ...draft, refusal });
        },
        mode,
      );
      const isTaken = outcome === DRAFT_TAKEN;
      if (draft === state.active) {
        update(
          isTaken
            ? { text: "", attachments: [] }
            : { ...draft, refusal: outcome },
        );
      }
      return isTaken;
    },
  };
}

export type ComposerDrafts = ReturnType<typeof createComposerDrafts>;
