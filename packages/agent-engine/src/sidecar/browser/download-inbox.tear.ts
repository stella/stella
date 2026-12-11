import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import type { BrowserDownload } from "@stll/api-contract/browser-control";

import { createDownloadInbox, type TakenDownloads } from "./download-inbox";
import type { ReceivedDownload } from "./downloads";

const THREAD_ID = "thread-1";
const DOC_URL = "https://court.test/decisions/42.pdf";
const RUN_IDS = ["run-1", "run-2"] as const;

type PendingSave = {
  saveId: number;
  deliveryId: string;
  runId: string;
  resolve: (received: ReceivedDownload) => void;
};

type ActiveTake = {
  takeId: number;
  runId: string;
  probeAfterForget: boolean;
  controller: AbortController;
  settled: boolean;
  result: TakenDownloads | null;
};

type InboxHarness = {
  now: number;
  timers: Map<() => void, number>;
  activeRunId: string | null;
  runModes: Record<string, "plan" | "ask">;
  forgottenRuns: Set<string>;
  waitingSettledCount: number;
  planStartedDeliveries: Set<string>;
  filedDeliveries: string[];
  nextDeliveryNum: number;
  nextSaveId: number;
  nextTakeId: number;
  startedDeliveries: string[];
  pendingSaves: PendingSave[];
  takes: ActiveTake[];
  handedOutPaths: Map<string, string[]>;
  inbox: ReturnType<typeof createDownloadInbox>;
};

type Act =
  | { op: "setRun"; runId: string | null; mode: "plan" | "ask" }
  | { op: "startDownload"; withDoc: boolean }
  | { op: "settleDownload"; deliveryId: string; stopped: boolean }
  | { op: "completeSave"; saveId: number; status: "saved" | "refused" }
  | { op: "startTake"; runId: string; withDoc: boolean }
  | { op: "abortTake"; takeId: number }
  | { op: "runTimers"; deltaMs: number }
  | { op: "forgetRun"; runId: string }
  | { op: "probeForgottenRun"; runId: string };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  activeRunId: string | null;
  forgottenRuns: string[];
  waitingSettledCount: number;
  pendingTimerCount: number;
  startedDeliveries: string[];
  pendingSaveIds: number[];
  openTakeIds: number[];
  planStartedDeliveries: string[];
  filedDeliveries: string[];
  handedOutByPath: { path: string; runIds: string[] }[];
  settledTakes: {
    takeId: number;
    runId: string;
    probeAfterForget: boolean;
    shownStatus: string | null;
    downloadPaths: string[];
    saving: number;
  }[];
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

const makeSavedDownload = (deliveryId: string): BrowserDownload => ({
  outcome: "saved",
  path: `/tmp/browser/${deliveryId}.pdf`,
  mime: "application/pdf",
  bytes: 1024,
  sourceUrl: DOC_URL,
  suggestedName: `${deliveryId}.pdf`,
});

const makeStoppedDownload = (): BrowserDownload => ({
  outcome: "stopped",
  reason: "interrupted",
  sourceUrl: DOC_URL,
  suggestedName: "stopped.pdf",
});

const inboxHost = host<InboxHarness, Act, Reply, Snap>({
  open: () => {
    let now = 1_700_000_000_000;
    const timers = new Map<() => void, number>();
    let activeRunId: string | null = "run-1";
    const runModes: Record<string, "plan" | "ask"> = {
      "run-1": "ask",
      "run-2": "ask",
    };
    const filedDeliveries: string[] = [];
    const pendingSaves: PendingSave[] = [];
    let nextSaveId = 1;

    const makeRun = (runId: string) => ({
      runId,
      threadId: THREAD_ID,
      workspaceDir: `/ws/${runId}`,
      approvals: runModes[runId] ?? "ask",
      fileDownload: async ({ path }: { path: string }) => {
        const deliveryId = path.split("/").at(-1)?.replace(".pdf", "") ?? path;
        filedDeliveries.push(deliveryId);
        return await Promise.resolve({
          status: "chat_file" as const,
          fileId: `file-${deliveryId}`,
          name: `${deliveryId}.pdf`,
        });
      },
    });

    const inbox = createDownloadInbox({
      clock: {
        now: () => now,
        schedule: (task, ms) => {
          timers.set(task, ms);
          return () => {
            timers.delete(task);
          };
        },
      },
      home: "/tmp",
      pageOf: () => DOC_URL,
      runOf: () => (activeRunId === null ? null : makeRun(activeRunId)),
      receive: async (download, { workspaceDir }) => {
        if (download.outcome === "stopped") {
          return {
            status: "refused",
            reason: "interrupted",
            message: "stopped",
            sourceUrl: download.sourceUrl,
          };
        }
        const deliveryId =
          download.suggestedName.replace(".pdf", "") || "unknown";
        const runId = workspaceDir.replace("/ws/", "");
        const saveId = nextSaveId++;
        return await new Promise<ReceivedDownload>((resolve) => {
          pendingSaves.push({ saveId, deliveryId, runId, resolve });
        });
      },
    });

    return {
      get now() {
        return now;
      },
      set now(value: number) {
        now = value;
      },
      timers,
      get activeRunId() {
        return activeRunId;
      },
      set activeRunId(value: string | null) {
        activeRunId = value;
      },
      runModes,
      forgottenRuns: new Set(),
      waitingSettledCount: 0,
      planStartedDeliveries: new Set(),
      filedDeliveries,
      nextDeliveryNum: 1,
      get nextSaveId() {
        return nextSaveId;
      },
      set nextSaveId(value: number) {
        nextSaveId = value;
      },
      nextTakeId: 1,
      startedDeliveries: [],
      pendingSaves,
      takes: [],
      handedOutPaths: new Map(),
      inbox,
    };
  },
  act: async (h, a) => {
    if (a.op === "setRun") {
      if (a.runId !== null && h.forgottenRuns.has(a.runId)) {
        return { op: "setRun", ok: false };
      }
      h.activeRunId = a.runId;
      if (a.runId !== null) {
        h.runModes[a.runId] = a.mode;
      }
      return { op: "setRun", ok: true };
    }

    if (a.op === "startDownload") {
      const deliveryId = `d${h.nextDeliveryNum++}`;
      h.startedDeliveries.push(deliveryId);
      if (h.activeRunId !== null && h.runModes[h.activeRunId] === "plan") {
        h.planStartedDeliveries.add(deliveryId);
      }
      h.inbox.arrive({
        type: "started",
        controllerId: THREAD_ID,
        deliveryId,
        shownDocument: a.withDoc ? DOC_URL : null,
      });
      await flushMicrotasks();
      return { op: "startDownload", ok: true };
    }

    if (a.op === "settleDownload") {
      const idx = h.startedDeliveries.indexOf(a.deliveryId);
      if (idx === -1) {
        return { op: "settleDownload", ok: false };
      }
      h.startedDeliveries.splice(idx, 1);
      if (h.activeRunId === null) {
        h.waitingSettledCount += 1;
      }
      h.inbox.arrive({
        type: "settled",
        controllerId: THREAD_ID,
        deliveryId: a.deliveryId,
        download: a.stopped
          ? makeStoppedDownload()
          : makeSavedDownload(a.deliveryId),
        shownDocument: DOC_URL,
      });
      await flushMicrotasks();
      return { op: "settleDownload", ok: true };
    }

    if (a.op === "completeSave") {
      const idx = h.pendingSaves.findIndex((s) => s.saveId === a.saveId);
      if (idx === -1) {
        return { op: "completeSave", ok: false };
      }
      const [save] = h.pendingSaves.splice(idx, 1);
      if (save === undefined) {
        return { op: "completeSave", ok: false };
      }
      if (a.status === "saved") {
        save.resolve({
          status: "saved",
          path: `downloads/${save.runId}/${save.deliveryId}.pdf`,
          bytes: 1024,
          sha256: `sha-${save.deliveryId}`,
          duplicate: false,
          sourceUrl: DOC_URL,
        });
      } else {
        save.resolve({
          status: "refused",
          reason: "too_large",
          message: "too large",
          sourceUrl: DOC_URL,
        });
      }
      await flushMicrotasks();
      return { op: "completeSave", ok: true };
    }

    if (a.op === "startTake") {
      if (h.forgottenRuns.has(a.runId)) {
        return { op: "startTake", ok: false };
      }
      const takeId = h.nextTakeId++;
      const controller = new AbortController();
      const rec: ActiveTake = {
        takeId,
        runId: a.runId,
        probeAfterForget: false,
        controller,
        settled: false,
        result: null,
      };
      h.takes.push(rec);
      const since = h.inbox.mark();
      if (h.startedDeliveries.length === 0) {
        h.waitingSettledCount = 0;
      }
      const takePromise = h.inbox
        .take(
          {
            runId: a.runId,
            threadId: THREAD_ID,
            workspaceDir: `/ws/${a.runId}`,
            approvals: h.runModes[a.runId] ?? "ask",
            fileDownload: async ({ path }: { path: string }) => {
              const deliveryId =
                path.split("/").at(-1)?.replace(".pdf", "") ?? path;
              h.filedDeliveries.push(deliveryId);
              return await Promise.resolve({
                status: "chat_file" as const,
                fileId: `file-${deliveryId}`,
                name: `${deliveryId}.pdf`,
              });
            },
          },
          {
            shownAddress: a.withDoc ? DOC_URL : null,
            signal: controller.signal,
            since,
            waitMs: 500,
          },
        )
        .then((res) => {
          rec.settled = true;
          rec.result = res;
          for (const d of res.downloads) {
            if (d.status === "saved") {
              const owners = h.handedOutPaths.get(d.path) ?? [];
              owners.push(a.runId);
              h.handedOutPaths.set(d.path, owners);
            }
          }
          return undefined;
        });
      await flushMicrotasks();
      await Promise.race([takePromise, Promise.resolve()]);
      return { op: "startTake", ok: true };
    }

    if (a.op === "abortTake") {
      const rec = h.takes.find((t) => t.takeId === a.takeId && !t.settled);
      if (rec === undefined) {
        return { op: "abortTake", ok: false };
      }
      rec.controller.abort();
      await flushMicrotasks();
      return { op: "abortTake", ok: true };
    }

    if (a.op === "runTimers") {
      h.now += a.deltaMs;
      const due = [...h.timers.keys()];
      h.timers.clear();
      for (const task of due) {
        task();
      }
      await flushMicrotasks();
      return { op: "runTimers", ok: true };
    }

    if (a.op === "forgetRun") {
      h.forgottenRuns.add(a.runId);
      if (h.activeRunId === a.runId) {
        h.activeRunId = null;
      }
      h.inbox.forgetRun(a.runId);
      await flushMicrotasks();
      return { op: "forgetRun", ok: true };
    }

    const takeId = h.nextTakeId++;
    const controller = new AbortController();
    controller.abort();
    const rec: ActiveTake = {
      takeId,
      runId: a.runId,
      probeAfterForget: true,
      controller,
      settled: false,
      result: null,
    };
    h.takes.push(rec);
    const res = await h.inbox.take(
      {
        runId: a.runId,
        threadId: THREAD_ID,
        workspaceDir: `/ws/${a.runId}`,
        approvals: "ask",
      },
      {
        shownAddress: DOC_URL,
        signal: controller.signal,
        since: h.inbox.mark(),
        waitMs: 0,
      },
    );
    rec.settled = true;
    rec.result = res;
    return { op: "probeForgottenRun", ok: true };
  },
  observe: (h) => ({
    activeRunId: h.activeRunId,
    forgottenRuns: [...h.forgottenRuns],
    waitingSettledCount: h.waitingSettledCount,
    pendingTimerCount: h.timers.size,
    startedDeliveries: [...h.startedDeliveries],
    pendingSaveIds: h.pendingSaves.map((s) => s.saveId),
    openTakeIds: h.takes.filter((t) => !t.settled).map((t) => t.takeId),
    planStartedDeliveries: [...h.planStartedDeliveries],
    filedDeliveries: [...h.filedDeliveries],
    handedOutByPath: [...h.handedOutPaths.entries()].map(([path, runIds]) => ({
      path,
      runIds: [...runIds],
    })),
    settledTakes: h.takes.flatMap((t) =>
      t.settled && t.result !== null
        ? [
            {
              takeId: t.takeId,
              runId: t.runId,
              probeAfterForget: t.probeAfterForget,
              shownStatus: t.result.shown?.status ?? null,
              downloadPaths: t.result.downloads.flatMap((d) =>
                d.status === "saved" ? [d.path] : [],
              ),
              saving: t.result.saving,
            },
          ]
        : [],
    ),
  }),
  close: (h) => {
    for (const t of h.takes) {
      if (!t.settled) {
        t.controller.abort();
      }
    }
    for (const task of [...h.timers.keys()]) {
      task();
    }
    h.timers.clear();
    h.inbox.clear();
  },
});

export default test<Act, Record<string, never>, { inbox: typeof inboxHost }>({
  id: "download-inbox",
  maxSteps: 22,
  concurrency: 3,
  hosts: { inbox: inboxHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.inbox;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "setRun", runId: "run-1", mode: "ask" }, 2),
      choice<Act>({ op: "setRun", runId: "run-1", mode: "plan" }, 2),
      choice<Act>({ op: "setRun", runId: "run-2", mode: "ask" }, 2),
      choice<Act>({ op: "setRun", runId: null, mode: "ask" }, 1),
      choice<Act>({ op: "startDownload", withDoc: true }, 3),
      choice<Act>({ op: "startDownload", withDoc: false }, 1),
      choice<Act>({ op: "runTimers", deltaMs: 600 }, 2),
    ];

    for (const deliveryId of snap.startedDeliveries) {
      out.push(
        choice<Act>({ op: "settleDownload", deliveryId, stopped: false }, 3),
      );
      out.push(
        choice<Act>({ op: "settleDownload", deliveryId, stopped: true }, 1),
      );
    }

    for (const saveId of snap.pendingSaveIds) {
      out.push(choice<Act>({ op: "completeSave", saveId, status: "saved" }, 3));
      out.push(
        choice<Act>({ op: "completeSave", saveId, status: "refused" }, 1),
      );
    }

    for (const runId of RUN_IDS) {
      if (!snap.forgottenRuns.includes(runId)) {
        out.push(choice<Act>({ op: "startTake", runId, withDoc: true }, 2));
        out.push(choice<Act>({ op: "forgetRun", runId }, 1));
      } else if (
        snap.waitingSettledCount === 0 &&
        snap.startedDeliveries.length === 0
      ) {
        out.push(choice<Act>({ op: "probeForgottenRun", runId }, 2));
      }
    }

    for (const takeId of snap.openTakeIds) {
      out.push(choice<Act>({ op: "abortTake", takeId }, 2));
    }

    return out;
  },
  act(w, a) {
    w.hosts.inbox.send(a);
  },
  check(w) {
    const snap = w.snapshots.inbox;

    // 1. Every saved download path is handed out at most once, and only to the run whose folder holds it.
    for (const { path, runIds } of snap.handedOutByPath) {
      expect(runIds.length, "handed-out-once").toEqual(1);
      const ownerRunId = runIds.at(0);
      assert(
        ownerRunId !== undefined && path.includes(`/${ownerRunId}/`),
        "no-cross-run-leak",
        `path ${path} handed out to wrong run ${String(ownerRunId)}`,
      );
    }

    // 2. Plan-started downloads are NEVER filed, even if a normal run later takes them.
    for (const filedId of snap.filedDeliveries) {
      assert(
        !snap.planStartedDeliveries.includes(filedId),
        "plan-never-filed",
        `plan-started download ${filedId} was filed`,
      );
    }

    // 3. When no takes are open, no timers should be leaked on the clock.
    if (snap.openTakeIds.length === 0) {
      expect(snap.pendingTimerCount, "no-leaked-timers").toEqual(0);
    }

    // 4. After forgetRun(runId), a forgotten run's known documents and unsaved entries must stay forgotten.
    for (const t of snap.settledTakes) {
      if (t.probeAfterForget) {
        expect(t.shownStatus, "forgotten-run-known-cleared").toEqual(null);
        const ownResurrected = t.downloadPaths.filter((p) =>
          p.includes(`/${t.runId}/`),
        );
        expect(ownResurrected.length, "forgotten-run-held-cleared").toEqual(0);
      }
    }
  },
});
