import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  DRIVE_ITEM_READ,
  getSharepointDriveItemIfChanged,
} from "@/api/handlers/sharepoint/graph-client";
import { uploadDriveItemContent } from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  type ObservedLink,
  sameContentTag,
} from "@/api/handlers/sharepoint/sync/link-observation";
import { secretSchema } from "@/api/lib/secret-brands";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import {
  withTestFetch,
  withTestFetchInterceptor,
} from "@/api/tests/helpers/test-fetch";

const ref = { driveId: "b!lease", itemId: "01LEASE" };
const accessToken = v.parse(secretSchema, "graph-write-token-a1");
const operations = [
  "save",
  "remote",
  "rename",
  "refresh",
  "push",
  "locked",
  "expire",
  "lose_answer",
] as const;
type Action = { op: (typeof operations)[number] };
const open = () => {
  const graph = createFakeGraph();
  const link: Pick<ObservedLink, "remoteEtag" | "remoteCtag"> = {
    remoteEtag: '"initial"',
    remoteCtag: '"original"',
  };
  graph.put(ref.driveId, ref.itemId, {
    eTag: link.remoteEtag,
    cTag: link.remoteCtag,
  });
  graph.rewriteUploads(ref.driveId, ref.itemId);
  return { graph, link, sequence: 0, local: 0, pulls: 0, last: "idle" };
};
type Snapshot = {
  last: string;
  pulls: number;
  writes: number;
  sessions: number;
  local: number;
};
const sync = host<ReturnType<typeof open>, Action, Action, Snapshot>({
  open,
  async act(app, action) {
    const { graph, link } = app;
    const { op } = action;
    const step = ++app.sequence;
    app.last = "idle";
    switch (op) {
      case "save":
        app.local = step;
        break;
      case "remote":
        graph.put(ref.driveId, ref.itemId, {
          eTag: `"edit-${step}"`,
          cTag: `"content-${step}"`,
        });
        break;
      case "rename": {
        const current = graph.item(ref.driveId, ref.itemId);
        graph.put(ref.driveId, ref.itemId, {
          eTag: `"rename-${step}"`,
          cTag: current.cTag,
          bytes: current.bytes,
        });
        break;
      }
      case "refresh": {
        const read = (
          await withTestFetch(
            graph.fetch,
            async () =>
              await getSharepointDriveItemIfChanged({
                accessToken,
                ...ref,
                ifNoneMatch: link.remoteEtag,
              }),
          )
        ).unwrap();
        if (read.type === DRIVE_ITEM_READ.notModified) {
          break;
        }
        const item = read.item;
        if (item.eTag === null || item.cTag === null) {
          app.last = "missing-tags";
          break;
        }
        if (!sameContentTag(link.remoteCtag, item.cTag)) {
          app.pulls++;
          app.local = step;
        }
        app.link = { remoteEtag: item.eTag, remoteCtag: item.cTag };
        break;
      }
      case "push":
      case "locked":
      case "expire":
      case "lose_answer": {
        graph.lock(ref.driveId, ref.itemId, op === "locked");
        let injected = false;
        const result = await withTestFetchInterceptor(
          async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (
              !injected &&
              (op === "lose_answer" || op === "expire") &&
              url.pathname.startsWith("/upload/")
            ) {
              graph.failFragments({ type: op });
              injected = true;
            }
            return await graph.fetch(input, init);
          },
          async () =>
            await uploadDriveItemContent({
              accessToken,
              ...ref,
              bytes: Buffer.from(`draft-${app.local}`),
              ifMatch: link.remoteEtag,
            }),
        );
        if (Result.isError(result)) {
          app.last = result.error.type;
        } else {
          app.last = "pushed";
          app.link = {
            remoteEtag: result.value.eTag,
            remoteCtag: result.value.cTag,
          };
        }
        break;
      }
      default:
        op satisfies never;
        panic("Unknown sync action");
    }
    return action;
  },
  observe: ({ graph, pulls, last, local }) => ({
    pulls,
    last,
    local,
    writes: graph.writes(),
    sessions: graph.openSessions(),
  }),
});

// Track logical changes independently of Graph's tags and rewritten bytes.
const initial = () => ({
  step: 0,
  stale: false,
  changed: false,
  writes: 0,
  pulls: 0,
  local: 0,
  last: "idle",
});
export default test<Action, ReturnType<typeof initial>, { sync: typeof sync }>({
  id: "sharepoint-revision-handoff",
  hosts: { sync },
  maxSteps: 40,
  state: initial,
  choices: () =>
    operations.map((op) => choice({ op }, op === "refresh" ? 3 : 1)),
  act(w, action) {
    const s = w.state;
    const { op } = action;
    s.step++;
    s.last = "idle";
    switch (op) {
      case "save":
        s.local = s.step;
        break;
      case "remote":
        s.changed = true;
        s.stale = true;
        break;
      case "rename":
        s.stale = true;
        break;
      case "refresh":
        if (s.changed) {
          s.pulls++;
          s.local = s.step;
        }
        s.stale = false;
        s.changed = false;
        break;
      case "push":
      case "locked":
      case "expire":
      case "lose_answer":
        if (s.stale || op === "locked") {
          s.last = "refused";
        } else {
          s.writes++;
          s.changed = op === "lose_answer";
          s.stale = s.changed;
          s.last = s.changed ? "unconfirmed" : "pushed";
        }
        break;
      default:
        op satisfies never;
        panic("Unknown sync action");
    }
    w.hosts.sync.send(action);
  },
  check(w) {
    const { last, local, pulls, writes } = w.state;
    const actual = w.snapshots.sync;
    expect(actual.sessions, "no-leaked-sessions").toEqual(0);
    expect([actual.last, actual.writes], "conditional-commit").toEqual([
      last,
      writes,
    ]);
    expect([actual.local, actual.pulls], "revision-lineage").toEqual([
      local,
      pulls,
    ]);
  },
});
