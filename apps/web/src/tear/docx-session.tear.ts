import { type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { panic } from "better-result";

import {
  checkpointBeforeLeave,
  type CheckpointConnection,
  prepareSnapshot,
} from "@/components/docx/checkpoint-protocol";
import { shouldFinalizeEditSession } from "@/components/docx/docx-browser-editor.logic";
import {
  createDocumentRecord,
  holdsUnwrittenChanges,
} from "@/components/docx/editor-snapshot";
import { createTypingEditor } from "@/components/docx/editor-snapshot.test-fixtures";
import {
  checkpointLeaveAction,
  type CheckpointOutcome,
} from "@/components/docx/use-edit-session.logic";

/** What the page learns of an upload, and whether its bytes were stored. */
type Answer = { outcome: CheckpointOutcome; isStored: boolean };
const SAVED: Answer = { outcome: { type: "saved" }, isStored: true };
const FAILURES: readonly Answer[] = [
  { outcome: { type: "unreachable", error: "offline" }, isStored: false },
  { outcome: { type: "unreachable", error: "no reply" }, isStored: true },
  { outcome: { type: "noSession" }, isStored: false },
];

type Action =
  | { op: "type" }
  /** The editor tells of the changes made so far. */
  | { op: "report" }
  | { op: "save" }
  | { op: "leave" }
  | { op: "write"; canWrite: boolean }
  | { op: "answer"; answer: Answer }
  | { op: "switchSession" }
  /** Nobody types, the editor has told of everything, the server answers. */
  | { op: "rest" };

type Snapshot = {
  typed: number;
  reported: number;
  stored: number;
  waitsFor: "nothing" | "writing" | "answer";
  /** The page asks before the tab closes. */
  asks: boolean;
  /** Hiding the page for good turns the stored text into the version. */
  seals: boolean;
  /** The text a checkpoint that ended just now called stored. */
  saidSaved: number | null;
  /** The text a leave that ended just now turns into the version. */
  finalizes: number | null;
  uploadsOfRun: number;
  hasRetry: boolean;
  isRested: boolean;
};

/** A step of the code under test that goes on when the model says so. */
const createGate = <T>() => {
  let waiting: PromiseWithResolvers<T> | null = null;
  return {
    isWaiting: () => waiting !== null,
    pass: async () => {
      waiting = Promise.withResolvers<T>();
      return await waiting.promise;
    },
    open: (value: T) => {
      waiting?.resolve(value);
      waiting = null;
    },
  };
};

const connect = (): CheckpointConnection => ({
  generation: 0,
  retryAfter: null,
});

const open = () => {
  const writing = createGate<boolean>();
  const answering = createGate<Answer>();
  const { editor, text, type } = createTypingEditor({ writing: writing.pass });
  const editorRef = { current: editor };
  const connection: { current: CheckpointConnection } = { current: connect() };
  const changeRevision = { current: 0 };
  let isDirty = false;
  let hasSessionChanges = false;
  let reported = 0;
  let stored = 0;
  let uploadsOfRun = 0;
  let saidSaved: number | null = null;
  let finalizes: number | null = null;
  let isRested = false;
  let running: Promise<void> | null = null;

  const record = createDocumentRecord({
    editorRef,
    onChange: (isUnsaved) => {
      isDirty = isUnsaved;
    },
  });
  const markUnsaved = () => {
    hasSessionChanges = true;
    record.markUnsaved();
  };
  const begin = (owner: CheckpointConnection, mode: "autosave" | "final") =>
    prepareSnapshot({
      owner,
      mode,
      connection,
      changeRevision,
      record: { markStored: record.markStored, markUnsaved },
      setAutosaveStatus: () => undefined,
      saveCheckpoint: async (buffer) => {
        uploadsOfRun++;
        const { outcome, isStored } = await answering.pass();
        if (isStored) {
          stored = buffer.byteLength;
        }
        return outcome;
      },
    });

  const report = () => {
    if (reported === text().length) {
      return;
    }
    reported = text().length;
    changeRevision.current++;
    markUnsaved();
  };
  const save = async () => {
    const result = await begin(connection.current, "autosave")(editor);
    if (result.type === "answered" && result.checkpoint.type === "saved") {
      saidSaved = result.buffer.byteLength;
    }
  };
  const leave = async () => {
    const owner = connection.current;
    if (
      !shouldFinalizeEditSession({
        isDirty,
        hasSessionChanges,
        hasPendingEditorChanges: holdsUnwrittenChanges(editor),
      })
    ) {
      finalizes = stored;
      return;
    }
    const snapshot = await checkpointBeforeLeave(
      () => (owner === connection.current ? begin(owner, "final") : null),
      editorRef,
      () => undefined,
    );
    if (
      snapshot &&
      checkpointLeaveAction(snapshot.checkpoint, { userEdited: true }).type ===
        "finalize"
    ) {
      finalizes = snapshot.buffer.byteLength;
      hasSessionChanges = false;
    }
  };

  /** Lets the code under test run until it waits for the model again. */
  const settle = async () => {
    for (let turn = 0; turn < 32; turn++) {
      await Promise.resolve();
    }
  };
  const run = (start: () => Promise<void>) => {
    uploadsOfRun = 0;
    running = start().finally(() => {
      running = null;
    });
  };
  const isRunning = () => running !== null;
  const finishRunning = async () => {
    while (isRunning()) {
      writing.open(true);
      answering.open(SAVED);
      await settle();
    }
  };

  const act = async (action: Action) => {
    saidSaved = null;
    finalizes = null;
    isRested = false;
    switch (action.op) {
      case "type":
        type("x");
        break;
      case "report":
        report();
        break;
      case "save":
        run(save);
        break;
      case "leave":
        run(leave);
        break;
      case "write":
        writing.open(action.canWrite);
        break;
      case "answer":
        answering.open(action.answer);
        break;
      case "switchSession":
        connection.current = connect();
        break;
      case "rest":
        await finishRunning();
        report();
        run(save);
        await finishRunning();
        isRested = true;
        break;
      default:
        action satisfies never;
        panic("Unhandled action");
    }
    await settle();
  };

  const waitsFor = (): Snapshot["waitsFor"] => {
    if (writing.isWaiting()) {
      return "writing";
    }
    return answering.isWaiting() ? "answer" : "nothing";
  };
  return {
    act,
    observe: (): Snapshot => ({
      typed: text().length,
      reported,
      stored,
      waitsFor: waitsFor(),
      asks: record.holdsUnsavedWork(),
      seals: !record.holdsUnsavedWork() && !answering.isWaiting(),
      saidSaved,
      finalizes,
      uploadsOfRun,
      hasRetry: connection.current.retryAfter !== null,
      isRested,
    }),
  };
};

const editor = host<ReturnType<typeof open>, Action, Action["op"], Snapshot>({
  open,
  act: async (session, action) => {
    await session.act(action);
    return action.op;
  },
  observe: (session) => session.observe(),
});

const UPLOADS_OF_A_LEAVE = 2;

// Typing, the editor's late report of it, a save and its answer come in any
// order. Whatever the order, the page may call the text saved, close without
// asking, or turn it into a version only when the server has all of it.
export default test<Action, Record<string, never>, { editor: typeof editor }>({
  id: "docx-session",
  maxSteps: 20,
  hosts: { editor },
  state: () => ({}),
  choices({ snapshots }): Choice<Action>[] {
    const { typed, reported, waitsFor } = snapshots.editor;
    const actions = [
      choice<Action>({ op: "type" }, 3),
      choice<Action>({ op: "rest" }, 1),
    ];
    if (reported < typed) {
      actions.push(choice<Action>({ op: "report" }, 2));
    }
    switch (waitsFor) {
      case "nothing":
        actions.push(
          choice<Action>({ op: "save" }, 3),
          choice<Action>({ op: "leave" }, 2),
        );
        break;
      case "writing":
        actions.push(
          choice<Action>({ op: "write", canWrite: true }, 4),
          choice<Action>({ op: "write", canWrite: false }, 1),
          choice<Action>({ op: "switchSession" }, 1),
        );
        break;
      case "answer":
        actions.push(
          choice<Action>({ op: "answer", answer: SAVED }, 4),
          choice<Action>({ op: "switchSession" }, 1),
        );
        for (const answer of FAILURES) {
          actions.push(choice<Action>({ op: "answer", answer }, 1));
        }
        break;
      default:
        waitsFor satisfies never;
        return panic("Unhandled wait");
    }
    return actions;
  },
  act({ hosts }, action) {
    hosts.editor.send(action);
  },
  check({ snapshots }) {
    const actual = snapshots.editor;
    const lacksText = actual.stored < actual.typed;
    if (lacksText) {
      expect(actual.asks, "closing-the-tab-asks-for-unstored-text").toEqual(
        true,
      );
      expect(actual.seals, "unstored-text-is-never-sealed").toEqual(false);
    }
    if (actual.saidSaved !== null) {
      expect(actual.saidSaved, "saved-means-the-server-has-it-all").toEqual(
        actual.typed,
      );
    }
    if (actual.finalizes !== null) {
      expect(actual.finalizes, "only-current-bytes-can-leave").toEqual(
        actual.typed,
      );
      expect(actual.stored, "a-version-comes-from-stored-bytes").toEqual(
        actual.typed,
      );
    }
    if (actual.isRested) {
      expect(lacksText, "a-quiet-save-stores-everything").toEqual(false);
      expect(actual.asks, "a-stored-document-is-not-asked-about").toEqual(
        false,
      );
      expect(actual.hasRetry, "nothing-is-left-to-retry").toEqual(false);
    }
    expect(
      actual.uploadsOfRun <= UPLOADS_OF_A_LEAVE,
      "bounded-snapshot-uploads",
    ).toEqual(true);
  },
});
