import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  UPLOAD_FRAGMENT_BYTES,
  uploadDriveItemContent,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import { secretSchema } from "@/api/lib/secret-brands";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { withTestFetchInterceptor } from "@/api/tests/helpers/test-fetch";

const ref = { driveId: "b!drafts", itemId: "01DRAFT" };
const accessToken = v.parse(secretSchema, "graph-write-token-a1");
const operations = [
  "takeover",
  "between_fragments",
  "late_reply",
  "lost_winner_reply",
  "expired_session",
  "retry",
  "locked",
  "save",
] as const;
type Action = { op: (typeof operations)[number] };

const open = () => {
  const graph = createFakeGraph();
  const eTag = '"initial"';
  graph.put(ref.driveId, ref.itemId, {
    eTag,
    cTag: '"first"',
    bytes: Buffer.from("initial"),
  });
  return {
    graph,
    step: 0,
    pending: { base: eTag, bytes: Buffer.from("first") },
    first: "idle",
    second: "idle",
  };
};
type Snapshot = {
  first: string;
  second: string;
  text: string;
  writes: number;
  sessions: number;
};

const uploads = host<ReturnType<typeof open>, Action, Action, Snapshot>({
  open,
  async act(app, action) {
    const { graph } = app;
    const { op } = action;
    const step = ++app.step;
    const currentTag = () => graph.item(ref.driveId, ref.itemId).eTag;
    if (op !== "retry") {
      app.pending = {
        base: currentTag(),
        bytes:
          op === "between_fragments"
            ? Buffer.alloc(UPLOAD_FRAGMENT_BYTES + 1, 65)
            : Buffer.from(`draft-${step}`),
      };
    }
    const send = async (bytes: Uint8Array, ifMatch: string) => {
      const result = await uploadDriveItemContent({
        ...ref,
        accessToken,
        bytes,
        ifMatch,
      });
      return Result.isError(result) ? result.error.type : "pushed";
    };
    graph.lock(ref.driveId, ref.itemId, op === "locked");
    app.second = "idle";
    let intercepted = false;
    app.first = await withTestFetchInterceptor(
      async (input, init) => {
        if (
          intercepted ||
          init?.method !== "PUT" ||
          op === "retry" ||
          op === "save" ||
          op === "locked"
        ) {
          return await graph.fetch(input, init);
        }
        // Only pause the first writer. The second runs through the same
        // client and fetch interceptor before the first gets its answer.
        intercepted = true;
        const held =
          op === "late_reply" || op === "between_fragments"
            ? await graph.fetch(input, init)
            : null;
        if (op === "lost_winner_reply") {
          graph.failFragments({ type: "lose_answer" });
        }
        app.second = await send(Buffer.from(`winner-${step}`), currentTag());
        if (op === "expired_session") {
          graph.failFragments({ type: "expire" });
        }
        return held ?? (await graph.fetch(input, init));
      },
      async () => await send(app.pending.bytes, app.pending.base),
    );
    return action;
  },
  observe: ({ graph, first, second }) => ({
    first,
    second,
    text: Buffer.from(graph.item(ref.driveId, ref.itemId).bytes)
      .subarray(0, 64)
      .toString(),
    writes: graph.writes(),
    sessions: graph.openSessions(),
  }),
});

const initial = () => ({
  step: 0,
  writes: 0,
  text: "initial",
  pending: "first",
  canRetry: true,
  first: "idle",
  second: "idle",
});
export default test<
  Action,
  ReturnType<typeof initial>,
  { uploads: typeof uploads }
>({
  id: "sharepoint-upload-overlap",
  hosts: { uploads },
  maxSteps: 16,
  state: initial,
  // Bound the cost of full-size fragments in the standard CI budget.
  choices: () =>
    operations.map((op) => choice({ op }, op === "between_fragments" ? 1 : 12)),
  act(w, action) {
    const s = w.state;
    const { op } = action;
    s.step++;
    if (op !== "retry") {
      s.pending = `draft-${s.step}`;
      s.canRetry = true;
    }
    s.first = "refused";
    s.second = "idle";
    switch (op) {
      case "locked":
        break;
      case "save":
      case "retry":
        if (s.canRetry) {
          s.first = "pushed";
          s.text = s.pending;
          s.writes++;
          s.canRetry = false;
        }
        break;
      case "late_reply":
      case "between_fragments":
      case "expired_session":
      case "takeover":
      case "lost_winner_reply":
        if (op === "late_reply") {
          s.first = "pushed";
          s.writes++;
        }
        s.second = op === "lost_winner_reply" ? "unconfirmed" : "pushed";
        s.writes++;
        s.text = `winner-${s.step}`;
        s.canRetry = false;
        break;
      default:
        op satisfies never;
        panic("Unknown upload schedule");
    }
    w.hosts.uploads.send(action);
  },
  check(w) {
    const { first, second, text, writes } = w.state;
    const actual = w.snapshots.uploads;
    expect(actual.text, "latest-content").toEqual(text);
    expect(actual.writes, "single-commit-per-version").toEqual(writes);
    expect([actual.first, actual.second], "writer-outcomes").toEqual([
      first,
      second,
    ]);
    expect(actual.sessions, "closed-upload-sessions").toEqual(0);
  },
});
