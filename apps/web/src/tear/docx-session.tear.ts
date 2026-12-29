import { type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { panic } from "better-result";

import {
  checkpointBeforeLeave,
  type CheckpointConnection,
  prepareSnapshot,
  resumeCheckpoint,
} from "@/components/docx/checkpoint-protocol";
import { shouldFinalizeEditSession } from "@/components/docx/docx-browser-editor.logic";
import {
  createDocumentRecord,
  type DocumentRecord,
  holdsUnwrittenChanges,
  type UnwrittenText,
} from "@/components/docx/editor-snapshot";
import { createTypingEditor } from "@/components/docx/editor-snapshot.test-fixtures";
import {
  type CheckpointLeaveAction,
  checkpointLeaveAction,
  type CheckpointOutcome,
  notifyReturningOwner,
} from "@/components/docx/use-edit-session.logic";
import { keysOf } from "@/lib/arrays";
import { APIError } from "@/lib/errors/api";

/** What the page learns of an upload, and whether its bytes were stored. */
const ANSWERS = {
  saved: { outcome: { type: "saved" }, isStored: true },
  offline: {
    outcome: { type: "unreachable", error: "offline" },
    isStored: false,
  },
  "no reply": {
    outcome: { type: "unreachable", error: "no reply" },
    isStored: true,
  },
  "no session": { outcome: { type: "noSession" }, isStored: false },
  "signed out": {
    outcome: {
      type: "refused",
      error: new APIError({ status: 401, message: "Sign in again" }),
    },
    isStored: false,
  },
  refused: {
    outcome: {
      type: "refused",
      error: new APIError({ status: 413, message: "Refused" }),
    },
    isStored: false,
  },
  "taken over": {
    outcome: {
      type: "recover",
      recover: async () => await Promise.resolve(false),
    },
    isStored: false,
  },
} as const satisfies Record<
  string,
  { outcome: CheckpointOutcome; isStored: boolean }
>;
type Answer = keyof typeof ANSWERS;
/** No server keeps the text either: it is safe only if the editor stays. */
const keepUnwritten = async (): Promise<UnwrittenText> =>
  await Promise.resolve({
    type: "onScreen",
    error: new Error("Nothing else keeps the text"),
  });

const FAILURES = keysOf(ANSWERS).filter((answer) => answer !== "saved");

type Action =
  | { op: "type" }
  /** The editor tells of the changes made so far. */
  | { op: "report" }
  | { op: "save" }
  | { op: "leave" }
  | { op: "write"; canWrite: boolean }
  | { op: "answer"; answer: Answer }
  | { op: "switchSession" }
  | { op: "online" }
  | { op: "signIn"; person: "owner" | "other" }
  /** The editor leaves the page, for good or until it is shown again. */
  | { op: "detach" }
  | { op: "attach" }
  /** Nobody types, the editor has told of everything, the server answers. */
  | { op: "rest" };

/** How a leave that ended just now ended, unless it made a version. */
type Left = {
  /** What the person is told; null when nothing happens. */
  says: Exclude<CheckpointLeaveAction["type"], "finalize"> | null;
  /** Whether the server's last answer to it was a refusal. */
  isRefused: boolean;
  hasMovedOn: boolean;
  /** How much of the text its last bytes hold. */
  copied: number;
};

type Snapshot = {
  isAttached: boolean;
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
  left: Left | null;
  uploadsOfRun: number;
  hasRetry: boolean;
  signedOut: boolean;
  waitingForSignIn: boolean;
  resumed: boolean;
  previousUploads: number;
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

/** Lets the code under test run until it waits for the model again. */
const settle = async () => {
  for (let turn = 0; turn < 32; turn++) {
    await Promise.resolve();
  }
};

type Typing = ReturnType<typeof createTypingEditor>;
type EditorSlot = { current: Typing["editor"] | null };
type ShowOptions = {
  typing: Typing;
  editorRef: EditorSlot;
  record: DocumentRecord;
};

/** Shows the editor as the page does, and returns what takes it away. */
const show = ({ typing, editorRef, record }: ShowOptions) => {
  typing.setOnPage(true);
  const detachFromRecord = record.attachEditor(typing.editor);
  editorRef.current = typing.editor;
  return () => {
    detachFromRecord?.();
    editorRef.current = null;
    typing.setOnPage(false);
  };
};

const answerToLeaving = (
  snapshot: NonNullable<Awaited<ReturnType<typeof checkpointBeforeLeave>>>,
  userEdited: boolean,
) =>
  snapshot.type === "unwritten"
    ? "report"
    : checkpointLeaveAction(snapshot, { userEdited }).type;

const connect = (): CheckpointConnection => ({
  generation: 0,
  retryAfter: null,
  waitingForSignIn: false,
  failures: 0,
  askedWaitMs: null,
});

const reconnect = (
  action: Extract<Action, { op: "online" | "signIn" }>,
  connection: CheckpointConnection,
  save: () => void,
) => {
  const member = { userId: "owner", organizationId: "firm" };
  const ownerReturned = action.op === "signIn" && action.person === "owner";
  const retry = (source: "member" | "online") => {
    if (resumeCheckpoint(connection, source, () => panic("No server pause"))) {
      save();
    }
  };
  if (action.op === "online") {
    retry("online");
  } else {
    notifyReturningOwner(
      {
        owner: member,
        active: member,
        page: member,
        known: { ...member, userId: action.person },
        ending: false,
        held: false,
      },
      () => retry("member"),
    );
  }
  return ownerReturned;
};

/** One operation at a time, with its serialization and server gates. */
const controlSaves = () => {
  const writing = createGate<boolean>();
  const answering = createGate<Answer>();
  let running: Promise<void> | null = null;
  let uploads = 0;
  const run = (start: () => Promise<void>) => {
    uploads = 0;
    running = start().finally(() => {
      running = null;
    });
  };
  const isRunning = () => running !== null;
  const finishRunning = async () => {
    while (isRunning()) {
      writing.open(true);
      answering.open("saved");
      await settle();
    }
  };

  const waitsFor = (): Snapshot["waitsFor"] => {
    if (writing.isWaiting()) {
      return "writing";
    }
    return answering.isWaiting() ? "answer" : "nothing";
  };
  return {
    writing,
    answering,
    run,
    finishRunning,
    waitsFor,
    noteUpload: () => {
      uploads++;
    },
    uploadCount: () => uploads,
  };
};

const open = () => {
  const gates = controlSaves();
  const typing = createTypingEditor({ writing: gates.writing.pass });
  const { editor, text, type } = typing;
  const editorRef: EditorSlot = { current: null };
  const connection: { current: CheckpointConnection } = { current: connect() };
  const changeRevision = { current: 0 };
  let signedOut = false;
  let previousUploads = 0;
  let resumed = false;
  let isDirty = false;
  let hasSessionChanges = false;
  let reported = 0;
  let stored = 0;
  let saidSaved: number | null = null;
  let finalizes: number | null = null;
  let left: Left | null = null;
  let lastAnswer: Answer | null = null;
  let copied = 0;
  let isRested = false;

  const record = createDocumentRecord((isUnsaved) => {
    isDirty = isUnsaved;
  });
  const attach = () => show({ typing, editorRef, record });
  let detach: (() => void) | null = attach();
  record.begin();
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
      record: { ...record, markUnsaved },
      keepUnwritten,
      setAutosaveStatus: () => undefined,
      captureContent: () => ({
        suggestions: [],
        noteStored: () => undefined,
        dropUnsent: () => undefined,
      }),
      saveCheckpoint: async (buffer) => {
        gates.noteUpload();
        copied = buffer.byteLength;
        lastAnswer = await gates.answering.pass();
        if (lastAnswer === "signed out" && owner === connection.current) {
          signedOut = true;
        }
        const { outcome, isStored } = ANSWERS[lastAnswer];
        if (isStored) {
          stored = buffer.byteLength;
        }
        if (outcome.type === "recover") {
          record.markUnsaved();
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
    lastAnswer = null;
    const end = (says: Left["says"]): Left => ({
      says,
      isRefused: lastAnswer !== null && lastAnswer !== "saved",
      hasMovedOn: owner !== connection.current,
      copied,
    });
    const snapshot = await checkpointBeforeLeave(
      () => (owner === connection.current ? begin(owner, "final") : null),
      editorRef,
      () => {
        left = end("report");
      },
    );
    if (!snapshot) {
      left ??= end(null);
      return;
    }
    const says = answerToLeaving(snapshot, hasSessionChanges);
    if (says !== "finalize") {
      left = end(says);
      return;
    }
    if (snapshot.type === "unwritten") {
      panic("An unwritten checkpoint cannot finalize");
    }
    finalizes = snapshot.buffer.byteLength;
    hasSessionChanges = false;
  };

  const act = async (action: Action) => {
    saidSaved = null;
    finalizes = null;
    left = null;
    isRested = false;
    previousUploads = gates.uploadCount();
    resumed = false;
    switch (action.op) {
      case "type":
        type("x");
        break;
      case "report":
        report();
        break;
      case "save":
        gates.run(save);
        break;
      case "leave":
        gates.run(leave);
        break;
      case "write":
        gates.writing.open(action.canWrite);
        break;
      case "answer":
        gates.answering.open(action.answer);
        break;
      case "online":
      case "signIn":
        resumed = reconnect(action, connection.current, () => gates.run(save));
        signedOut = !resumed;
        break;
      case "switchSession":
        connection.current = connect();
        break;
      case "detach":
        detach?.();
        detach = null;
        // The page ends its connection in the commit that takes the editor.
        connection.current = connect();
        break;
      case "attach":
        detach = attach();
        break;
      case "rest":
        await gates.finishRunning();
        report();
        gates.run(save);
        await gates.finishRunning();
        isRested = true;
        break;
      default:
        action satisfies never;
        panic("Unhandled action");
    }
    await settle();
  };

  return {
    act,
    observe: (): Snapshot => ({
      isAttached: detach !== null,
      typed: text().length,
      reported,
      stored,
      waitsFor: gates.waitsFor(),
      asks: record.holdsUnsavedWork(),
      seals: !record.holdsUnsavedWork() && !gates.answering.isWaiting(),
      saidSaved,
      finalizes,
      left,
      uploadsOfRun: gates.uploadCount(),
      hasRetry: connection.current.retryAfter !== null,
      signedOut,
      waitingForSignIn: connection.current.waitingForSignIn,
      resumed,
      previousUploads,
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
    const { isAttached, typed, reported, waitsFor } = snapshots.editor;
    if (snapshots.editor.signedOut) {
      return [
        choice<Action>({ op: "type" }, 2),
        choice<Action>({ op: "report" }, 1),
        choice<Action>({ op: "online" }, 1),
        choice<Action>({ op: "signIn", person: "other" }, 2),
        choice<Action>({ op: "signIn", person: "owner" }, 4),
      ];
    }
    const actions = isAttached
      ? [
          choice<Action>({ op: "type" }, 3),
          choice<Action>({ op: "rest" }, 1),
          choice<Action>({ op: "detach" }, 1),
        ]
      : [choice<Action>({ op: "attach" }, 2)];
    if (isAttached && reported < typed) {
      actions.push(choice<Action>({ op: "report" }, 2));
    }
    switch (waitsFor) {
      case "nothing":
        if (isAttached) {
          actions.push(
            choice<Action>({ op: "save" }, 3),
            choice<Action>({ op: "leave" }, 2),
          );
        }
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
          choice<Action>({ op: "answer", answer: "saved" }, 4),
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
    expect(actual.waitingForSignIn, "only-the-owner-resumes-a-401").toEqual(
      actual.signedOut,
    );
    if (actual.signedOut) {
      expect(actual.waitsFor, "no-upload-while-signed-out").toEqual("nothing");
      expect(actual.uploadsOfRun, "no-send-for-another-person").toEqual(
        actual.previousUploads,
      );
      expect(actual.hasRetry, "keep-the-retry-for-the-owner").toEqual(true);
      expect(actual.finalizes, "never-finalize-while-signed-out").toEqual(null);
    }
    if (actual.resumed) {
      expect(actual.waitsFor, "owner-return-starts-a-fresh-snapshot").toEqual(
        "writing",
      );
    }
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
    if (actual.left !== null) {
      const { copied, hasMovedOn, isRefused, says } = actual.left;
      expect(
        says !== null || !isRefused || hasMovedOn,
        "a-refused-leave-tells-the-person",
      ).toEqual(true);
      expect(
        says !== "close" || !lacksText,
        "closing-without-a-word-loses-nothing",
      ).toEqual(true);
      expect(
        says !== "recover" ||
          copied === actual.typed ||
          actual.uploadsOfRun === UPLOADS_OF_A_LEAVE,
        "the-copy-to-give-up-is-the-newest",
      ).toEqual(true);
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
