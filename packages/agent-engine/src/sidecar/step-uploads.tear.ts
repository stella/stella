import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { Result } from "better-result";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { keepStepOutput, stepOutputRunDir } from "./step-outputs";
import {
  createStepUploads,
  type StepUploadOutcome,
  type StepUploads,
} from "./step-uploads";

const RUN_ID = "0b6f5c8e-2d3a-4f1b-9c7e-5a4d3b2c1e0f";
const TOOL_IDS = ["tc-1", "tc-2", "tc-3"] as const;

type PendingUpload = {
  uploadId: number;
  stepKey: string;
  resolve: (outcome: StepUploadOutcome) => void;
};

type StepUploadsHarness = {
  root: string;
  pendingDir: string;
  awaitedDir: string;
  stepKeys: string[];
  uploads: StepUploads;
  nextUploadId: number;
  pendingUploads: PendingUpload[];
  activeUploads: number;
  maxConcurrentUploads: number;
  sentSteps: Set<string>;
  doneSteps: Set<string>;
  duplicateDoneUploads: number;
  uploadsStartedAfterEnd: number;
  ended: boolean;
  closedCalled: boolean;
  closeBeforeLeave: boolean;
  leaveMax: number | null;
  leaveFailed: boolean;
  leftResult: { stepKeys: string[]; dropped: number } | null;
  withdrawn: boolean;
  trackedPromises: Promise<unknown>[];
};

type Act =
  | { op: "send"; idx: 0 | 1 | 2 }
  | { op: "settleUpload"; uploadId: number; outcome: StepUploadOutcome }
  | { op: "leave"; max: 1 | 3 }
  | { op: "withdraw" }
  | { op: "close" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  pendingUploadIds: number[];
  maxConcurrentUploads: number;
  sentCount: number;
  doneSteps: string[];
  unsentExpected: string[];
  duplicateDoneUploads: number;
  uploadsStartedAfterEnd: number;
  ended: boolean;
  closedCalled: boolean;
  closeBeforeLeave: boolean;
  leaveMax: number | null;
  leaveFailed: boolean;
  leftResult: { stepKeys: string[]; dropped: number } | null;
  withdrawn: boolean;
  pendingDirExists: boolean;
  awaitedExists: boolean;
  awaitedNames: string[];
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
};

const stepUploadsHost = host<StepUploadsHarness, Act, Reply, Snap>({
  open: async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "stella-step-uploads-tear-"),
    );
    const runDir = stepOutputRunDir(root, RUN_ID);
    const pendingDir = `${runDir}.pending`;
    const awaitedDir = `${runDir}.awaited`;

    const stepKeys: string[] = [];
    for (const toolCallId of TOOL_IDS) {
      const kept = await keepStepOutput({
        stepOutputDir: root,
        workspaceDir: root,
        runId: RUN_ID,
        toolCallId,
        output: {
          type: "command",
          output: `output-${toolCallId}`,
        },
      });
      if (Result.isOk(kept) && kept.value !== null) {
        stepKeys.push(kept.value.stepKey);
      }
    }

    const state: Omit<StepUploadsHarness, "uploads"> = {
      root,
      pendingDir,
      awaitedDir,
      stepKeys,
      nextUploadId: 1,
      pendingUploads: [],
      activeUploads: 0,
      maxConcurrentUploads: 0,
      sentSteps: new Set(),
      doneSteps: new Set(),
      duplicateDoneUploads: 0,
      uploadsStartedAfterEnd: 0,
      ended: false,
      closedCalled: false,
      closeBeforeLeave: false,
      leaveMax: null,
      leaveFailed: false,
      leftResult: null,
      withdrawn: false,
      trackedPromises: [],
    };

    const uploads = createStepUploads({
      pendingDir,
      awaitedDir,
      keptFile: (stepKey) => path.join(runDir, stepKey),
      log: () => undefined,
      // Deterministic immediate timer for send() waitMs so Tear never sleeps on wall clock.
      timer: () => ({
        promise: Promise.resolve("waited" as const),
        cancel: () => undefined,
      }),
      upload: async (step, signal) => {
        if (state.ended) {
          state.uploadsStartedAfterEnd += 1;
        }
        if (state.doneSteps.has(step.stepKey)) {
          state.duplicateDoneUploads += 1;
        }
        const uploadId = state.nextUploadId++;
        state.activeUploads += 1;
        if (state.activeUploads > state.maxConcurrentUploads) {
          state.maxConcurrentUploads = state.activeUploads;
        }
        return await new Promise<StepUploadOutcome>((resolve) => {
          const finish = (outcome: StepUploadOutcome) => {
            const idx = state.pendingUploads.findIndex(
              (u) => u.uploadId === uploadId,
            );
            if (idx === -1) {
              return;
            }
            state.pendingUploads.splice(idx, 1);
            state.activeUploads = Math.max(0, state.activeUploads - 1);
            if (outcome === "done") {
              state.doneSteps.add(step.stepKey);
            }
            resolve(outcome);
          };
          state.pendingUploads.push({
            uploadId,
            stepKey: step.stepKey,
            resolve: finish,
          });
          if (signal.aborted) {
            finish("away");
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              finish("away");
            },
            { once: true },
          );
        });
      },
    });

    return {
      root: state.root,
      pendingDir: state.pendingDir,
      awaitedDir: state.awaitedDir,
      stepKeys: state.stepKeys,
      uploads,
      get nextUploadId() {
        return state.nextUploadId;
      },
      set nextUploadId(v: number) {
        state.nextUploadId = v;
      },
      pendingUploads: state.pendingUploads,
      get activeUploads() {
        return state.activeUploads;
      },
      set activeUploads(v: number) {
        state.activeUploads = v;
      },
      get maxConcurrentUploads() {
        return state.maxConcurrentUploads;
      },
      set maxConcurrentUploads(v: number) {
        state.maxConcurrentUploads = v;
      },
      sentSteps: state.sentSteps,
      doneSteps: state.doneSteps,
      get duplicateDoneUploads() {
        return state.duplicateDoneUploads;
      },
      set duplicateDoneUploads(v: number) {
        state.duplicateDoneUploads = v;
      },
      get uploadsStartedAfterEnd() {
        return state.uploadsStartedAfterEnd;
      },
      set uploadsStartedAfterEnd(v: number) {
        state.uploadsStartedAfterEnd = v;
      },
      get ended() {
        return state.ended;
      },
      set ended(v: boolean) {
        state.ended = v;
      },
      get closedCalled() {
        return state.closedCalled;
      },
      set closedCalled(v: boolean) {
        state.closedCalled = v;
      },
      get closeBeforeLeave() {
        return state.closeBeforeLeave;
      },
      set closeBeforeLeave(v: boolean) {
        state.closeBeforeLeave = v;
      },
      get leaveMax() {
        return state.leaveMax;
      },
      set leaveMax(v: number | null) {
        state.leaveMax = v;
      },
      get leaveFailed() {
        return state.leaveFailed;
      },
      set leaveFailed(v: boolean) {
        state.leaveFailed = v;
      },
      get leftResult() {
        return state.leftResult;
      },
      set leftResult(v: { stepKeys: string[]; dropped: number } | null) {
        state.leftResult = v;
      },
      get withdrawn() {
        return state.withdrawn;
      },
      set withdrawn(v: boolean) {
        state.withdrawn = v;
      },
      trackedPromises: state.trackedPromises,
    };
  },
  act: async (h, a) => {
    if (a.op === "send") {
      const stepKey = h.stepKeys.at(a.idx);
      if (stepKey === undefined || h.ended || h.sentSteps.has(stepKey)) {
        return { op: "send", ok: false };
      }
      h.sentSteps.add(stepKey);
      await h.uploads.send({ stepKey, kind: "command" }, 1);
      await flushMicrotasks();
      return { op: "send", ok: true };
    }

    if (a.op === "settleUpload") {
      const entry = h.pendingUploads.find((u) => u.uploadId === a.uploadId);
      if (entry === undefined) {
        return { op: "settleUpload", ok: false };
      }
      entry.resolve(a.outcome);
      await flushMicrotasks();
      return { op: "settleUpload", ok: true };
    }

    if (a.op === "leave") {
      if (h.ended) {
        return { op: "leave", ok: false };
      }
      if (h.closedCalled) {
        h.closeBeforeLeave = true;
      }
      h.ended = true;
      h.leaveMax = a.max;
      const res = await h.uploads.leave(a.max);
      if (Result.isOk(res)) {
        h.leftResult = {
          stepKeys: [...res.value.stepKeys],
          dropped: res.value.more,
        };
      } else {
        h.leaveFailed = true;
      }
      await flushMicrotasks();
      return { op: "leave", ok: Result.isOk(res) };
    }

    if (a.op === "withdraw") {
      if (!h.ended || h.leftResult === null) {
        return { op: "withdraw", ok: false };
      }
      await h.uploads.withdraw();
      h.withdrawn = true;
      await flushMicrotasks();
      return { op: "withdraw", ok: true };
    }

    h.ended = true;
    h.closedCalled = true;
    await h.uploads.close();
    await flushMicrotasks();
    return { op: "close", ok: true };
  },
  observe: async (h) => {
    const pendingDirExists = existsSync(h.pendingDir);
    const awaitedExists = existsSync(h.awaitedDir);
    let awaitedNames: string[] = [];
    if (awaitedExists) {
      const entries = await Result.tryPromise(
        async () => await readdir(h.awaitedDir),
      );
      if (Result.isOk(entries)) {
        awaitedNames = entries.value.toSorted();
      }
    }
    const unsentExpected = [...h.sentSteps]
      .filter((k) => !h.doneSteps.has(k))
      .toSorted();
    return {
      pendingUploadIds: h.pendingUploads.map((u) => u.uploadId),
      maxConcurrentUploads: h.maxConcurrentUploads,
      sentCount: h.sentSteps.size,
      doneSteps: [...h.doneSteps].toSorted(),
      unsentExpected,
      duplicateDoneUploads: h.duplicateDoneUploads,
      uploadsStartedAfterEnd: h.uploadsStartedAfterEnd,
      ended: h.ended,
      closedCalled: h.closedCalled,
      closeBeforeLeave: h.closeBeforeLeave,
      leaveMax: h.leaveMax,
      leaveFailed: h.leaveFailed,
      leftResult: h.leftResult === null ? null : { ...h.leftResult },
      withdrawn: h.withdrawn,
      pendingDirExists,
      awaitedExists,
      awaitedNames,
    };
  },
  close: async (h) => {
    h.ended = true;
    h.closedCalled = true;
    await h.uploads.close();
    await rm(h.root, { recursive: true, force: true });
  },
});

export default test<
  Act,
  Record<string, never>,
  { uploads: typeof stepUploadsHost }
>({
  id: "sidecar-step-uploads",
  maxSteps: 14,
  concurrency: 2,
  hosts: { uploads: stepUploadsHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.uploads;
    const out: Choice<Act>[] = [];
    if (!snap.ended) {
      out.push(choice<Act>({ op: "send", idx: 0 }, 3));
      out.push(choice<Act>({ op: "send", idx: 1 }, 3));
      out.push(choice<Act>({ op: "send", idx: 2 }, 3));
      out.push(choice<Act>({ op: "leave", max: 1 }, 1));
      out.push(choice<Act>({ op: "leave", max: 3 }, 2));
      out.push(choice<Act>({ op: "close" }, 1));
    }
    if (snap.ended && snap.leftResult !== null && !snap.withdrawn) {
      out.push(choice<Act>({ op: "withdraw" }, 2));
    }
    for (const uploadId of snap.pendingUploadIds) {
      out.push(
        choice<Act>({ op: "settleUpload", uploadId, outcome: "done" }, 3),
      );
      out.push(
        choice<Act>({ op: "settleUpload", uploadId, outcome: "retry" }, 2),
      );
      out.push(
        choice<Act>({ op: "settleUpload", uploadId, outcome: "away" }, 2),
      );
    }
    return out;
  },
  act(w, a) {
    w.hosts.uploads.send(a);
  },
  check(w) {
    const snap = w.snapshots.uploads;

    // One step is uploaded at a time.
    assert(
      snap.maxConcurrentUploads <= 1,
      "single-step-in-flight",
      `saw ${snap.maxConcurrentUploads} concurrent step uploads`,
    );

    // No step that returned "done" is ever uploaded again.
    expect(snap.duplicateDoneUploads, "done-step-never-re-uploaded").toEqual(0);

    // No new upload starts after leave() or close().
    expect(
      snap.uploadsStartedAfterEnd,
      "no-upload-after-leave-or-close",
    ).toEqual(0);

    // leave() never fails under normal fixture conditions.
    expect(snap.leaveFailed, "leave-succeeds").toEqual(false);

    // After shutdown finishes, pendingDir is absent.
    if (snap.ended && snap.pendingUploadIds.length === 0) {
      expect(
        snap.pendingDirExists,
        "pending-dir-absent-after-shutdown",
      ).toEqual(false);
    }

    // After leave(), returned stepKeys always match awaitedDir; when close() did not pre-empt leave(), they partition all remaining unsent steps.
    if (snap.leftResult !== null && !snap.withdrawn) {
      expect(
        new Set(snap.leftResult.stepKeys).size,
        "leave-keys-unique",
      ).toEqual(snap.leftResult.stepKeys.length);
      for (const key of snap.leftResult.stepKeys) {
        assert(
          snap.unsentExpected.includes(key),
          "leave-key-was-unsent",
          `leave returned unexpected key ${key}`,
        );
      }
      if (
        !snap.closeBeforeLeave &&
        !snap.closedCalled &&
        snap.leaveMax !== null
      ) {
        const expectedKept = Math.min(
          snap.leaveMax,
          snap.unsentExpected.length,
        );
        expect(
          snap.leftResult.stepKeys.length,
          "leave-respects-max-cap",
        ).toEqual(expectedKept);
        expect(snap.leftResult.dropped, "leave-more-equals-remainder").toEqual(
          snap.unsentExpected.length - expectedKept,
        );
      }
      expect(snap.awaitedExists, "awaited-dir-exists-iff-steps-remain").toEqual(
        snap.leftResult.stepKeys.length > 0,
      );
      expect(snap.awaitedNames, "awaited-dir-matches-returned-keys").toEqual(
        [...snap.leftResult.stepKeys].toSorted(),
      );
    }

    // After withdraw(), awaitedDir is removed.
    if (snap.withdrawn) {
      expect(snap.awaitedExists, "withdraw-removes-awaited-dir").toEqual(false);
    }
  },
});
