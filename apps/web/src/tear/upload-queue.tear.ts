import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import { APIError } from "@/lib/errors/api";

import { UploadQueue } from "../lib/upload-queue";

const CONCURRENCY = 2;

type PendingUpload = {
  uploadId: number;
  runTag: number;
  fileName: string;
  aborted: boolean;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
};

type QueueHarness = {
  queue: UploadQueue<string>;
  files: File[];
  currentRunTag: number;
  nextUploadId: number;
  pendingUploads: PendingUpload[];
  activeCurrentRunCount: number;
  maxConcurrentCurrentRun: number;
  doneEvents: {
    runTag: number;
    completed: number;
    failed: number;
    total: number;
    cancelled: boolean;
    activeCurrentAtDone: number;
  }[];
};

type Act =
  | { op: "enqueue"; count: 1 | 2 | 3; duplicate: boolean }
  | { op: "pause" }
  | { op: "resume" }
  | { op: "cancel" }
  | { op: "retryFailed" }
  | {
      op: "settleUpload";
      uploadId: number;
      outcome: "ok" | "permanent" | "conflict";
    };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  state: string;
  progress: { completed: number; failed: number; total: number };
  failedCount: number;
  pendingUploadIds: number[];
  activeCurrentRunCount: number;
  maxConcurrentCurrentRun: number;
  doneEvents: {
    runTag: number;
    completed: number;
    failed: number;
    total: number;
    cancelled: boolean;
    activeCurrentAtDone: number;
  }[];
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

const makeHttpError = (status: number) =>
  new APIError({
    status,
    message: `HTTP ${String(status)}`,
  });

const uploadQueueHost = host<QueueHarness, Act, Reply, Snap>({
  open: () => {
    const files = [
      new File(["a"], "a.pdf", { type: "application/pdf" }),
      new File(["b"], "b.pdf", { type: "application/pdf" }),
      new File(["c"], "c.pdf", { type: "application/pdf" }),
    ];

    const h: QueueHarness = {
      queue: new UploadQueue<string>(async (file, signal) => {
        const uploadId = h.nextUploadId++;
        const runTag = h.currentRunTag;
        h.activeCurrentRunCount += 1;
        if (h.activeCurrentRunCount > h.maxConcurrentCurrentRun) {
          h.maxConcurrentCurrentRun = h.activeCurrentRunCount;
        }
        return await new Promise<string>((resolve, reject) => {
          const entry: PendingUpload = {
            uploadId,
            runTag,
            fileName: file.name,
            aborted: signal.aborted,
            resolve: (val) => {
              if (entry.runTag === h.currentRunTag) {
                h.activeCurrentRunCount = Math.max(
                  0,
                  h.activeCurrentRunCount - 1,
                );
              }
              resolve(val);
            },
            reject: (err) => {
              if (entry.runTag === h.currentRunTag) {
                h.activeCurrentRunCount = Math.max(
                  0,
                  h.activeCurrentRunCount - 1,
                );
              }
              reject(err);
            },
          };
          signal.addEventListener(
            "abort",
            () => {
              entry.aborted = true;
            },
            { once: true },
          );
          h.pendingUploads.push(entry);
        });
      }, CONCURRENCY),
      files,
      currentRunTag: 0,
      nextUploadId: 1,
      pendingUploads: [],
      activeCurrentRunCount: 0,
      maxConcurrentCurrentRun: 0,
      doneEvents: [],
    };

    h.queue.on("done", (ev) => {
      h.doneEvents.push({
        runTag: h.currentRunTag,
        completed: ev.completed.length,
        failed: ev.failed.length,
        total: h.queue.getProgress().total,
        cancelled: ev.cancelled,
        activeCurrentAtDone: h.activeCurrentRunCount,
      });
    });

    return h;
  },
  act: async (h, a) => {
    if (a.op === "enqueue") {
      const st = h.queue.getState();
      if (st !== "idle" && st !== "done") {
        return { op: "enqueue", ok: false };
      }
      h.currentRunTag += 1;
      h.activeCurrentRunCount = 0;
      const first = h.files.at(0);
      const second = h.files.at(1);
      const batch =
        a.duplicate && first !== undefined && second !== undefined
          ? [first, first, second].slice(0, a.count)
          : h.files.slice(0, a.count);
      h.queue.enqueue(batch);
      await flushMicrotasks();
      return { op: "enqueue", ok: true };
    }

    if (a.op === "pause") {
      h.queue.pause();
      await flushMicrotasks();
      return { op: "pause", ok: true };
    }

    if (a.op === "resume") {
      h.queue.resume();
      await flushMicrotasks();
      return { op: "resume", ok: true };
    }

    if (a.op === "cancel") {
      const st = h.queue.getState();
      if (st === "idle" || st === "done" || st === "cancelled") {
        return { op: "cancel", ok: false };
      }
      h.queue.cancel();
      h.activeCurrentRunCount = 0;
      await flushMicrotasks();
      return { op: "cancel", ok: true };
    }

    if (a.op === "retryFailed") {
      const st = h.queue.getState();
      if (st !== "done" && st !== "cancelled") {
        return { op: "retryFailed", ok: false };
      }
      h.currentRunTag += 1;
      h.activeCurrentRunCount = 0;
      h.queue.retryFailed();
      await flushMicrotasks();
      return { op: "retryFailed", ok: true };
    }

    const idx = h.pendingUploads.findIndex((u) => u.uploadId === a.uploadId);
    if (idx === -1) {
      return { op: "settleUpload", ok: false };
    }
    const [upload] = h.pendingUploads.splice(idx, 1);
    if (upload === undefined) {
      return { op: "settleUpload", ok: false };
    }
    if (a.outcome === "ok") {
      upload.resolve(`ok-${upload.fileName}`);
    } else if (a.outcome === "permanent") {
      upload.reject(makeHttpError(400));
    } else {
      // 409 conflict is retryable in retryFailed() without sleeping in processFile().
      upload.reject(makeHttpError(409));
    }
    await flushMicrotasks();
    return { op: "settleUpload", ok: true };
  },
  observe: (h) => ({
    state: h.queue.getState(),
    progress: h.queue.getProgress(),
    failedCount: h.queue.getFailedFiles().length,
    pendingUploadIds: h.pendingUploads.map((u) => u.uploadId),
    activeCurrentRunCount: h.activeCurrentRunCount,
    maxConcurrentCurrentRun: h.maxConcurrentCurrentRun,
    doneEvents: [...h.doneEvents],
  }),
  close: async (h) => {
    h.queue.cancel();
    for (const u of [...h.pendingUploads]) {
      u.reject(makeHttpError(400));
    }
    h.pendingUploads.length = 0;
    await flushMicrotasks();
  },
});

export default test<
  Act,
  Record<string, never>,
  { queue: typeof uploadQueueHost }
>({
  id: "upload-queue",
  maxSteps: 18,
  concurrency: 3,
  hosts: { queue: uploadQueueHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.queue;
    const out: Choice<Act>[] = [];
    if (snap.state === "idle" || snap.state === "done") {
      out.push(choice<Act>({ op: "enqueue", count: 2, duplicate: false }, 2));
      out.push(choice<Act>({ op: "enqueue", count: 3, duplicate: false }, 2));
      out.push(choice<Act>({ op: "enqueue", count: 3, duplicate: true }, 2));
    }
    if (snap.state === "running") {
      out.push(choice<Act>({ op: "pause" }, 1));
      out.push(choice<Act>({ op: "cancel" }, 2));
    }
    if (snap.state === "paused") {
      out.push(choice<Act>({ op: "resume" }, 2));
      out.push(choice<Act>({ op: "cancel" }, 2));
    }
    if (snap.state === "done" || snap.state === "cancelled") {
      out.push(choice<Act>({ op: "retryFailed" }, 3));
    }
    for (const uploadId of snap.pendingUploadIds) {
      out.push(choice<Act>({ op: "settleUpload", uploadId, outcome: "ok" }, 3));
      out.push(
        choice<Act>({ op: "settleUpload", uploadId, outcome: "conflict" }, 3),
      );
      out.push(
        choice<Act>({ op: "settleUpload", uploadId, outcome: "permanent" }, 1),
      );
    }
    return out;
  },
  act(w, a) {
    w.hosts.queue.send(a);
  },
  check(w) {
    const snap = w.snapshots.queue;
    const { completed, failed, total } = snap.progress;

    // Never exceed concurrency cap for the active run.
    assert(
      snap.maxConcurrentCurrentRun <= CONCURRENCY,
      "concurrency-cap",
      `saw ${snap.maxConcurrentCurrentRun} concurrent uploads (cap ${CONCURRENCY})`,
    );

    // Accounting never exceeds total.
    assert(
      completed + failed <= total,
      "progress-within-total",
      `completed(${completed}) + failed(${failed}) > total(${total})`,
    );

    // Every non-cancelled "done" event must have zero in-flight current-run uploads
    // and account for every file in the batch, and each run emits done at most once.
    const seenRunTags = new Set<number>();
    for (const ev of snap.doneEvents) {
      assert(
        !seenRunTags.has(ev.runTag),
        "at-most-one-done-per-run",
        `run ${ev.runTag} emitted multiple done events`,
      );
      seenRunTags.add(ev.runTag);
      if (!ev.cancelled) {
        expect(ev.activeCurrentAtDone, "no-premature-done").toEqual(0);
        expect(
          ev.completed + ev.failed,
          "done-event-complete-partition",
        ).toEqual(ev.total);
      }
    }

    if (snap.state === "done") {
      expect(completed + failed, "done-accounts-all-files").toEqual(total);
      expect(snap.activeCurrentRunCount, "done-has-no-active-uploads").toEqual(
        0,
      );
    }
  },
});
