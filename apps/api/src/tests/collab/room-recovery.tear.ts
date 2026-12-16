import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { panic } from "better-result";

import {
  DOCUMENT_OP_SCHEMA_VERSION,
  DOCUMENT_OP_TYPES,
  type DocumentBatch,
  INHERIT_RUN_PROPS,
  OP_STORIES,
} from "@stll/docx-core/ops";
import {
  type CanonicalRoomRecord,
  restoreCanonicalRoomAuthority,
} from "@stll/folio-core/controller/canonicalRoomAuthority";
import {
  createDocx,
  createEmptyDocument,
  FolioDocxReviewer,
} from "@stll/folio-core/server";

const actors = ["left", "right"] as const;
type Actor = (typeof actors)[number];
const operations = [
  "edit",
  "offline",
  "defer",
  "lost",
  "crash",
  "retry",
  "takeover",
] as const;
type Action = { actor: Actor; op: (typeof operations)[number] };
const open = async () => {
  const { document } = await FolioDocxReviewer.openRoomBase(
    await createDocx(createEmptyDocument({ initialText: "." })),
  );
  const first = document.package.document.content.at(0);
  if (first?.type !== "paragraph" || !first.paraId) {
    return panic("Missing canonical paragraph");
  }
  const records: CanonicalRoomRecord[] = [];
  const restore = () =>
    restoreCanonicalRoomAuthority({ document, records }).unwrap();
  const authority = restore();
  for (const actor of actors) {
    const lease = authority.grantIdLease(actor);
    lease.answer.unwrap();
    records.push(...lease.records);
  }
  const pending: Record<Actor, DocumentBatch[]> = { left: [], right: [] };
  return {
    authority,
    restore,
    records,
    pending,
    blockId: first.paraId,
    step: 0,
  };
};

const roomText = (authority: Awaited<ReturnType<typeof open>>["authority"]) => {
  const paragraph = authority.document.package.document.content.at(0);
  if (paragraph?.type !== "paragraph") {
    return panic("Missing edited paragraph");
  }
  const text = paragraph.content
    .flatMap((run) =>
      run.type === "run"
        ? run.content.map((leaf) => (leaf.type === "text" ? leaf.text : ""))
        : [],
    )
    .join("");
  return text;
};

type Snapshot = {
  text: string;
  restored: string;
  journal: { actor: string; opId: string }[];
  revision: number;
};
const room = host<Awaited<ReturnType<typeof open>>, Action, Action, Snapshot>({
  open,
  act(app, action) {
    const step = ++app.step;
    const { actor, op } = action;
    if (op === "takeover") {
      app.authority = app.restore();
      return action;
    }
    const batch =
      op === "retry"
        ? app.pending[actor].shift()
        : ({
            schema: DOCUMENT_OP_SCHEMA_VERSION,
            actor,
            opId: `edit-${step}`,
            baseRev: op === "offline" ? 0 : app.authority.headRev,
            ops: [
              {
                type: DOCUMENT_OP_TYPES.INSERT_TEXT,
                at: { story: OP_STORIES.MAIN, blockId: app.blockId, offset: 0 },
                text: String.fromCodePoint(64 + step),
                runProps: INHERIT_RUN_PROPS,
              },
            ],
          } as const satisfies DocumentBatch);
    if (!batch) {
      return action;
    }
    if (op === "defer") {
      // The editor keeps the base revision it saw before losing transport.
      app.pending[actor].push(batch);
      return action;
    }
    const result = app.authority.submit(batch);
    if (result.answer.type !== "ack") {
      return panic("A plain text insert should sequence", result.answer.reason);
    }
    if (op !== "crash") {
      app.records.push(...result.records);
    }
    if (op === "lost" || op === "crash") {
      // Both disconnects look identical to the editor. Only a lost reply
      // already has a durable record when its operation is retried.
      app.pending[actor].push(batch);
      app.authority = app.restore();
    }
    return action;
  },
  observe({ authority, restore }) {
    return {
      text: roomText(authority),
      restored: roomText(restore()),
      journal: authority.journal.map(({ actor, opId }) => ({ actor, opId })),
      revision: authority.headRev,
    };
  },
});

const initial = () => ({
  step: 0,
  text: ".",
  pending: new Array<{ actor: Actor; id: number; anchor: string }>(),
  committed: new Array<{ id: number; actor: Actor }>(),
});
export default test<Action, ReturnType<typeof initial>, { room: typeof room }>({
  id: "collaboration-room-recovery",
  hosts: { room },
  maxSteps: 16,
  state: initial,
  choices: () =>
    actors.flatMap((actor) =>
      operations.map((op) => choice({ op, actor }, op === "retry" ? 3 : 1)),
    ),
  act(w, action) {
    const state = w.state;
    const step = ++state.step;
    const { actor, op } = action;
    // Each edit targets the start of its base revision. Later inserts
    // at the same gap follow earlier ones, just before the original anchor.
    const pending = state.pending.findIndex((entry) => entry.actor === actor);
    const retry =
      op === "retry" && pending !== -1
        ? state.pending.splice(pending, 1).at(0)
        : undefined;
    const edit =
      op === "retry"
        ? retry
        : {
            actor,
            id: step,
            anchor: op === "offline" ? "." : state.text.charAt(0),
          };
    if (edit && (op === "lost" || op === "crash" || op === "defer")) {
      state.pending.push(edit);
    }
    if (
      edit &&
      op !== "takeover" &&
      op !== "crash" &&
      op !== "defer" &&
      !state.committed.some(({ id }) => id === edit.id)
    ) {
      state.committed.push({ id: edit.id, actor: edit.actor });
      state.text = state.text.replace(
        edit.anchor,
        () => String.fromCodePoint(64 + edit.id) + edit.anchor,
      );
    }
    w.hosts.room.send(action);
  },
  check(w) {
    const { committed } = w.state;
    const actual = w.snapshots.room;
    expect(actual.revision, "durable-revision").toEqual(committed.length);
    expect(actual.journal, "one-record-per-edit").toEqual(
      committed.map(({ id, actor }) => ({ actor, opId: `edit-${id}` })),
    );
    expect(actual.text, "sequenced-editor-text").toEqual(w.state.text);
    expect(actual.restored, "replayed-editor-text").toEqual(actual.text);
  },
});
