// Must run first so test environment defaults exist before importing API modules.
import "@/api/tests/setup-env";

import { EventType } from "@ag-ui/core";
import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { panic } from "better-result";
import * as v from "valibot";

import {
  CHAT_CONSULT_LOCAL_MODE,
  CHAT_CONSULT_MAX_PREVIEW_BYTES,
  CHAT_CONSULT_STATUS,
  CHAT_CONSULT_WORKER_STATUS,
  type ChatConsultActivityContent,
  chatConsultActivityContentSchema,
  type ChatConsultWorkerRecord,
} from "@stll/api-contract/chat-consult";

import {
  type ChatConsultPlan,
  type ConsultWorkerProgressUpdate,
  type ConsultWorkersOutcome,
  type ExecuteCloudConsultWorkerFn,
  runConsultWorkers,
} from "@/api/handlers/chat/multi-model-consult";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type WorkerIndex = 0 | 1 | 2;

type Act =
  | { op: "emit_preview"; index: WorkerIndex; attempt: 1 | 2 }
  | { op: "resolve_ok"; index: WorkerIndex }
  | { op: "resolve_error"; index: WorkerIndex }
  | { op: "throw_unexpected"; index: WorkerIndex }
  | { op: "abort_parent" }
  | { op: "advance" };

type Reply = { op: Act["op"]; index?: WorkerIndex };

type ObservedWorkerState = {
  readonly status: ChatConsultWorkerRecord["status"];
  readonly answer?: string;
};

type Snap = {
  readonly aborted: boolean;
  readonly done: boolean;
  readonly settledCount: number;
  readonly settledMask: readonly boolean[];
  readonly snapshots: readonly ChatConsultActivityContent[];
  readonly outcome: ConsultWorkersOutcome | null;
  readonly pendingAdvance: boolean;
};

type CloudWorkerResult = Awaited<ReturnType<ExecuteCloudConsultWorkerFn>>;

type GateDirective =
  | { readonly kind: "result"; readonly value: CloudWorkerResult }
  | { readonly kind: "throw"; readonly message: string };

type ConsultHarness = {
  readonly abortController: AbortController;
  readonly gates: readonly PromiseWithResolvers<GateDirective>[];
  readonly progressCallbacks: (
    ((update: ConsultWorkerProgressUpdate) => void) | undefined
  )[];
  readonly settled: boolean[];
  readonly generator: ReturnType<typeof runConsultWorkers>;
  readonly snapshots: ChatConsultActivityContent[];
  aborted: boolean;
  done: boolean;
  outcome: ConsultWorkersOutcome | null;
  pendingAdvance: boolean;
};

const WORKER_INDICES: readonly WorkerIndex[] = [0, 1, 2];

const SAMPLE_HISTORY: readonly ChatMessage[] = [
  {
    id: "m-user-1",
    role: "user",
    parts: [
      { type: "text", content: "Compare indemnity caps under Czech law." },
    ],
  },
];

const makeStubModel = (modelId: string): ResolvedTanStackTextModel =>
  asTestRaw<ResolvedTanStackTextModel>({
    provider: "openai",
    modelId,
    keySource: "byok",
  });

const buildPlan = (): ChatConsultPlan => ({
  localMode: CHAT_CONSULT_LOCAL_MODE.completion,
  workers: WORKER_INDICES.map((index) => ({
    kind: "cloud" as const,
    id: `worker-${index + 1}`,
    target: {
      kind: "cloud" as const,
      provider: "openai" as const,
      modelId: `model-${index + 1}`,
    },
    model: makeStubModel(`model-${index + 1}`),
    encodedModelId: `openai:model-${index + 1}`,
  })),
  synthesizer: {
    kind: "cloud",
    target: {
      kind: "cloud",
      provider: "openai",
      modelId: "gpt-5.4",
    },
    model: makeStubModel("gpt-5.4"),
    encodedModelId: "openai:gpt-5.4",
  },
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const extractActivitySnapshot = (
  chunk: PublicStreamChunk,
): ChatConsultActivityContent | null => {
  if (chunk.type !== EventType.ACTIVITY_SNAPSHOT) {
    return null;
  }
  const parsed = v.safeParse(chatConsultActivityContentSchema, chunk.content);
  return parsed.success ? parsed.output : null;
};

const EMPTY_USAGE = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
};

const consultHost = host<ConsultHarness, Act, Reply, Snap>({
  open: () => {
    const abortController = new AbortController();
    const gates = WORKER_INDICES.map(() =>
      Promise.withResolvers<GateDirective>(),
    );
    const settled = [false, false, false];
    const progressCallbacks: (
      ((update: ConsultWorkerProgressUpdate) => void) | undefined
    )[] = [undefined, undefined, undefined];
    const generator = runConsultWorkers({
      plan: buildPlan(),
      runId: "tear-consult-run",
      history: SAMPLE_HISTORY,
      abortSignal: abortController.signal,
      workerTimeoutMs: 60_000,
      progressFlushMs: 0,
      executeWorker: async ({ worker, onProgress }) => {
        const index = Number(worker.id.replace("worker-", "")) - 1;
        progressCallbacks[index] = onProgress;
        const gate = gates.at(index);
        if (gate === undefined) {
          return {
            outcome: "failed",
            transcript: [],
            reason: "run-error",
            message: "unknown worker",
            usage: EMPTY_USAGE,
          };
        }
        const directive = await gate.promise;
        if (directive.kind === "throw") {
          panic(directive.message);
        }
        return directive.value;
      },
    });
    return {
      abortController,
      gates,
      progressCallbacks,
      settled,
      generator,
      snapshots: [],
      aborted: false,
      done: false,
      outcome: null,
      pendingAdvance: false,
    };
  },
  act: async (h, a) => {
    if (a.op === "emit_preview") {
      const notifyProgress = h.progressCallbacks.at(a.index);
      if (notifyProgress !== undefined) {
        notifyProgress({
          attempt: a.attempt,
          preview: `Partial text for worker-${a.index + 1} attempt ${a.attempt}`,
        });
      }
      await flushMicrotasks();
      return { op: a.op, index: a.index };
    }
    if (a.op === "resolve_ok") {
      const gate = h.gates.at(a.index);
      if (!h.settled[a.index] && gate !== undefined) {
        h.settled[a.index] = true;
        gate.resolve({
          kind: "result",
          value: {
            outcome: "completed",
            transcript: [],
            text: `Answer from worker-${a.index + 1}`,
            usage: EMPTY_USAGE,
          },
        });
        await flushMicrotasks();
      }
      return { op: a.op, index: a.index };
    }
    if (a.op === "resolve_error") {
      const gate = h.gates.at(a.index);
      if (!h.settled[a.index] && gate !== undefined) {
        h.settled[a.index] = true;
        gate.resolve({
          kind: "result",
          value: {
            outcome: "failed",
            transcript: [],
            reason: "run-error",
            message: `Provider failed for worker-${a.index + 1}`,
            usage: EMPTY_USAGE,
          },
        });
        await flushMicrotasks();
      }
      return { op: a.op, index: a.index };
    }
    if (a.op === "throw_unexpected") {
      const gate = h.gates.at(a.index);
      if (!h.settled[a.index] && gate !== undefined) {
        h.settled[a.index] = true;
        gate.resolve({
          kind: "throw",
          message: `Unexpected throw ${a.index + 1}`,
        });
        await flushMicrotasks();
      }
      return { op: a.op, index: a.index };
    }
    if (a.op === "abort_parent") {
      if (!h.aborted) {
        h.aborted = true;
        h.abortController.abort();
        for (const index of WORKER_INDICES) {
          const gate = h.gates.at(index);
          if (!h.settled[index] && gate !== undefined) {
            h.settled[index] = true;
            gate.resolve({
              kind: "result",
              value: {
                outcome: "failed",
                transcript: [],
                reason: "run-error",
                message: "Cancelled",
                usage: EMPTY_USAGE,
              },
            });
          }
        }
        await flushMicrotasks();
      }
      return { op: a.op };
    }
    if (!h.done && !h.pendingAdvance) {
      h.pendingAdvance = true;
      const stepPromise = h.generator.next().then((step) => {
        h.pendingAdvance = false;
        if (step.done) {
          h.done = true;
          h.outcome = step.value;
        } else {
          const snap = extractActivitySnapshot(step.value);
          if (snap !== null) {
            h.snapshots.push(snap);
          }
        }
        return undefined;
      });
      await flushMicrotasks();
      await Promise.race([stepPromise, Promise.resolve()]);
    }
    return { op: "advance" };
  },
  observe: (h) => ({
    aborted: h.aborted,
    done: h.done,
    settledCount: h.settled.filter(Boolean).length,
    settledMask: [...h.settled],
    snapshots: [...h.snapshots],
    outcome: h.outcome,
    pendingAdvance: h.pendingAdvance,
  }),
  close: (h) => {
    if (!h.aborted) {
      h.abortController.abort();
    }
    for (const index of WORKER_INDICES) {
      const gate = h.gates.at(index);
      if (!h.settled[index] && gate !== undefined) {
        h.settled[index] = true;
        gate.resolve({
          kind: "result",
          value: {
            outcome: "failed",
            transcript: [],
            reason: "run-error",
            message: "Closed",
            usage: EMPTY_USAGE,
          },
        });
      }
    }
  },
});

export default test<
  Act,
  Record<string, never>,
  { consult: typeof consultHost }
>({
  id: "multi-model-consult-lifecycle",
  maxSteps: 20,
  concurrency: 3,
  hosts: { consult: consultHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.consult;
    const out: Choice<Act>[] = [];
    if (!snap.done && !snap.pendingAdvance) {
      out.push(choice<Act>({ op: "advance" }, 5));
    }
    for (const index of WORKER_INDICES) {
      out.push(choice<Act>({ op: "emit_preview", index, attempt: 1 }, 2));
      out.push(choice<Act>({ op: "emit_preview", index, attempt: 2 }, 1));
      if (!snap.settledMask[index]) {
        out.push(choice<Act>({ op: "resolve_ok", index }, 3));
        out.push(choice<Act>({ op: "resolve_error", index }, 2));
        out.push(choice<Act>({ op: "throw_unexpected", index }, 2));
      }
    }
    if (!snap.aborted && !snap.done) {
      out.push(choice<Act>({ op: "abort_parent" }, 1));
    }
    return out;
  },
  act(w, a) {
    w.hosts.consult.send(a);
  },
  check(w) {
    const snap = w.snapshots.consult;
    const seenTerminal = new Map<string, ObservedWorkerState>();
    const maxAttempt = new Map<string, number>();
    const encoder = new TextEncoder();
    for (const activity of snap.snapshots) {
      expect(
        activity.workers.map((worker) => worker.id),
        "stable-worker-order",
      ).toEqual(["worker-1", "worker-2", "worker-3"]);
      for (const worker of activity.workers) {
        if (worker.attempt !== undefined) {
          const prevAttempt = maxAttempt.get(worker.id) ?? 1;
          assert(
            worker.attempt >= prevAttempt,
            `monotonic-attempt:${worker.id}:${worker.attempt}<${prevAttempt}`,
          );
          maxAttempt.set(worker.id, worker.attempt);
        }
        if (
          worker.status === CHAT_CONSULT_WORKER_STATUS.working &&
          worker.preview !== undefined
        ) {
          assert(
            encoder.encode(worker.preview).byteLength <=
              CHAT_CONSULT_MAX_PREVIEW_BYTES,
            `preview-within-byte-cap:${worker.id}`,
          );
        }
        const prev = seenTerminal.get(worker.id);
        if (prev !== undefined) {
          expect(worker.status, "no-terminal-resurrection").toEqual(
            prev.status,
          );
          if (
            worker.status === CHAT_CONSULT_WORKER_STATUS.done &&
            prev.answer !== undefined
          ) {
            expect(worker.answer, "no-post-terminal-mutation").toEqual(
              prev.answer,
            );
          }
        } else if (worker.status !== CHAT_CONSULT_WORKER_STATUS.working) {
          if (worker.durationMs !== undefined) {
            assert(
              worker.durationMs >= 0,
              `non-negative-duration:${worker.id}`,
            );
          }
          seenTerminal.set(worker.id, {
            status: worker.status,
            ...(worker.status === CHAT_CONSULT_WORKER_STATUS.done
              ? { answer: worker.answer }
              : {}),
          });
        }
      }
    }
    if (snap.done && snap.outcome !== null) {
      const finalWorkers = snap.outcome.snapshot.workers;
      for (const worker of finalWorkers) {
        assert(
          worker.status !== CHAT_CONSULT_WORKER_STATUS.working,
          "all-workers-terminal-at-end",
          `worker ${worker.id} was still working when consult finished`,
        );
      }
      const doneWorkers = finalWorkers.filter(
        (
          worker,
        ): worker is Extract<
          ChatConsultWorkerRecord,
          { status: typeof CHAT_CONSULT_WORKER_STATUS.done }
        > => worker.status === CHAT_CONSULT_WORKER_STATUS.done,
      );
      if (snap.outcome.outcome === "ready_to_synthesize") {
        assert(
          doneWorkers.length > 0,
          "synthesis-requires-done-worker",
          "ready_to_synthesize emitted with zero done workers",
        );
        expect(snap.outcome.snapshot.status, "synthesizing-status").toEqual(
          CHAT_CONSULT_STATUS.synthesizing,
        );
        for (const worker of doneWorkers) {
          assert(
            snap.outcome.synthesisInstructions.includes(worker.answer),
            "synthesis-includes-done-answer",
            `missing answer for ${worker.id}`,
          );
        }
      } else if (snap.outcome.outcome === "all_failed") {
        expect(doneWorkers.length, "all-failed-has-zero-done").toEqual(0);
        expect(snap.outcome.snapshot.status, "failed-status").toEqual(
          CHAT_CONSULT_STATUS.failed,
        );
      } else {
        expect(snap.aborted, "cancelled-only-when-aborted").toEqual(true);
        expect(snap.outcome.snapshot.status, "cancelled-status").toEqual(
          CHAT_CONSULT_STATUS.cancelled,
        );
      }
    }
  },
});
