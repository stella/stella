import { type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";

import {
  checkpointBeforeLeave,
  type CheckpointConnection,
  prepareSnapshot,
} from "@/components/docx/checkpoint-protocol";
import { checkpointLeaveAction } from "@/components/docx/use-edit-session.logic";

type Interruption =
  | "none"
  | "editDuringSave"
  | "editDuringUpload"
  | "offline"
  | "switchDuringSave"
  | "switchDuringUpload";
type Action =
  | { op: "edit" }
  | { op: "autosave"; during: Interruption }
  | {
      op: "leave";
      during: Interruption | "bothSnapshots" | "noBuffer" | "lostLease";
    };

type Snapshot = {
  draft: number;
  dirty: boolean;
  retry: boolean;
  readyToFinalize: number | null;
  uploads: number;
};

const connect = (): CheckpointConnection => ({
  generation: 0,
  retryAfter: null,
});

type Session = Omit<Snapshot, "retry"> & {
  connection: { current: CheckpointConnection };
  revision: { current: number };
};

const open = (): Session => ({
  connection: { current: connect() },
  revision: { current: 0 },
  dirty: false,
  draft: 0,
  uploads: 0,
  readyToFinalize: null,
});

const edit = (session: Session) => {
  session.revision.current++;
  session.dirty = true;
};

// A document's byte length identifies its content. Inject events at the two
// await boundaries rather than relying on timer ordering during replay.
const editor = host<Session, Action, Action["op"], Snapshot>({
  open,
  act: async (session, action) => {
    session.readyToFinalize = null;
    if (action.op === "edit") {
      edit(session);
      return action.op;
    }
    const { connection, revision } = session;
    const owner = connection.current;
    let attempts = 0;
    const save = async () => {
      attempts++;
      const buffer = new ArrayBuffer(revision.current);
      await Promise.resolve();
      if (action.during === "switchDuringSave") {
        connection.current = connect();
      }
      if (action.during === "editDuringSave" && attempts === 1) {
        edit(session);
      }
      return buffer;
    };
    const prepare = (mode: "autosave" | "final") =>
      prepareSnapshot({
        mode,
        owner,
        connection,
        changeRevision: revision,
        markDirty: () => {
          session.dirty = true;
        },
        setAutosaveStatus: () => undefined,
        captureSuggestions: () => () => [],
        saveCheckpoint: async (buffer) => {
          session.uploads++;
          await Promise.resolve();
          if (action.during === "switchDuringUpload") {
            connection.current = connect();
            return { type: "unreachable", error: "previous session" };
          }
          if (action.during === "offline") {
            return { type: "unreachable", error: "offline" };
          }
          if (action.during === "lostLease") {
            return { type: "noSession" };
          }
          if (
            (action.during === "editDuringUpload" && attempts === 1) ||
            action.during === "bothSnapshots"
          ) {
            edit(session);
          }
          // Like useEditSession, the transport acknowledges the uploaded
          // snapshot. The writer must restore the guard for any later input.
          session.draft = buffer.byteLength;
          session.dirty = false;
          return { type: "saved" };
        },
      });
    if (action.op === "autosave") {
      const upload = prepare("autosave");
      await upload(await save());
    } else {
      const snapshot = await checkpointBeforeLeave(
        () => (owner === connection.current ? prepare("final") : null),
        {
          current: {
            save: async () =>
              action.during === "noBuffer" ? null : await save(),
          },
        },
        () => undefined,
      );
      if (snapshot) {
        const leave = checkpointLeaveAction(snapshot.checkpoint, {
          userEdited: true,
        });
        if (leave.type === "finalize" || leave.type === "close") {
          session.readyToFinalize = snapshot.buffer.byteLength;
        }
      }
    }
    return action.op;
  },
  observe: ({ draft, dirty, connection, readyToFinalize, uploads }) => ({
    draft,
    dirty,
    retry: connection.current.retryAfter !== null,
    readyToFinalize,
    uploads,
  }),
});

const interruptions: readonly Interruption[] = [
  "none",
  "offline",
  "editDuringSave",
  "editDuringUpload",
  "switchDuringSave",
  "switchDuringUpload",
];

// Each action is a drained round. Edits and ownership changes overlap the
// actual snapshot inside that round. A blocked exit must support a clean retry.
export default test<
  Action,
  Snapshot & { latest: number; recover: boolean },
  { editor: typeof editor }
>({
  id: "docx-session",
  maxSteps: 16,
  hosts: { editor },
  state: () => ({
    latest: 0,
    draft: 0,
    dirty: false,
    retry: false,
    readyToFinalize: null,
    uploads: 0,
    recover: false,
  }),
  choices({ state }): Choice<Action>[] {
    if (state.recover) {
      return [choice<Action>({ op: "leave", during: "none" }, 1)];
    }
    const actions = [choice<Action>({ op: "edit" }, 3)];
    if (!state.dirty) {
      return actions;
    }
    for (const during of interruptions) {
      actions.push(
        choice<Action>({ op: "autosave", during }, 1),
        choice<Action>({ op: "leave", during }, 1),
      );
    }
    actions.push(
      choice<Action>({ op: "leave", during: "bothSnapshots" }, 1),
      choice<Action>({ op: "leave", during: "noBuffer" }, 1),
      choice<Action>({ op: "leave", during: "lostLease" }, 1),
    );
    return actions;
  },
  act({ state, hosts }, action) {
    hosts.editor.send(action);
    state.readyToFinalize = null;
    if (action.op === "edit") {
      state.latest++;
      state.dirty = true;
      return;
    }
    const leaving = action.op === "leave";
    const before = state.latest;
    const { during } = action;
    if (during !== "noBuffer") {
      state.retry = during === "offline";
      if (during !== "switchDuringSave") {
        state.uploads++;
      }
    }
    switch (during) {
      case "bothSnapshots":
        state.latest += 2;
        state.draft = before + 1;
        state.uploads++;
        break;
      case "editDuringSave":
      case "editDuringUpload":
        state.latest++;
        state.draft = leaving ? state.latest : before;
        if (leaving) {
          state.uploads++;
        }
        break;
      case "none":
        state.draft = before;
        break;
      case "switchDuringSave":
      case "switchDuringUpload":
      case "offline":
      case "noBuffer":
      case "lostLease":
        break;
    }
    state.dirty = state.draft !== state.latest;
    state.recover = leaving && state.dirty;
    if (leaving && !state.dirty) {
      state.readyToFinalize = state.latest;
    }
  },
  check({ state, snapshots }) {
    const actual = snapshots.editor;
    expect(actual.readyToFinalize, "only-current-bytes-can-leave").toEqual(
      state.readyToFinalize,
    );
    expect(actual.dirty, "newer-edits-stay-guarded").toEqual(state.dirty);
    expect(actual.draft, "stored-draft").toEqual(state.draft);
    expect(actual.retry, "retry-belongs-to-live-session").toEqual(state.retry);
    expect(actual.uploads, "bounded-snapshot-uploads").toEqual(state.uploads);
  },
});
