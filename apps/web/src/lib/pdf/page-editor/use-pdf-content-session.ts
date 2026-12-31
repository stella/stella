import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";

import { notifyUserProblem } from "@/lib/errors/user-toast";
import type {
  Bounds,
  ContentCommand,
  ContentPreview,
  EditReply,
  EditRequest,
  TextRun,
  TextStyle,
} from "@/lib/pdf/page-editor/content-edit";

import {
  type ContentHistory,
  recordEdit,
  stepHistory,
} from "./pdf-content-history";

type Draft = {
  angle: number;
  bounds: Bounds;
  text: string;
  original: TextRun | null;
  style: TextStyle;
};
export const draftChanged = ({ text, original, style }: Draft) =>
  original === null
    ? text.length > 0
    : text !== original.text ||
      original.size !== style.size ||
      original.bold !== style.bold ||
      original.italic !== style.italic;
type SessionOptions = {
  bytes: Uint8Array;
  resume?: ContentHistory | undefined;
  onCommit: (bytes: Uint8Array) => void;
};
type Inspection =
  | { type: "loading" | "blocked" | "failed" }
  | { type: "ready"; preview: ContentPreview };
const WORKER_TIMEOUT_MS = 30_000;

const listen = (
  worker: Worker,
  signal: AbortSignal,
  finish: (reply: EditReply) => void,
) => {
  worker.addEventListener(
    "message",
    ({ data }: MessageEvent<EditReply>) => finish(data),
    { signal },
  );
  worker.addEventListener("error", () => finish({ type: "failed" }), {
    signal,
  });
  worker.addEventListener("messageerror", () => finish({ type: "failed" }), {
    signal,
  });
};
export const usePDFContentSession = ({
  bytes,
  resume,
  onCommit,
}: SessionOptions) => {
  const t = useTranslations("workspaces.pdf.contentEditor");
  const [history, setHistory] = useState<ContentHistory>(
    resume ?? {
      past: [],
      present: { bytes, page: 1 },
      future: [],
    },
  );
  const [page, setPage] = useState(1);
  const [inspection, setInspection] = useState<Inspection>({ type: "loading" });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [operation, setOperation] = useState<"idle" | "read" | "write">("idle");
  const workerRef = useRef<Worker | null>(null);
  const active = useRef<(() => void) | null>(null);
  const dirty =
    operation === "write" || (draft !== null && draftChanged(draft));
  const completion = useRef<Promise<boolean> | null>(null);
  const send = ({
    command,
    current,
    target,
    inspected,
  }: {
    command: ContentCommand;
    current: ContentHistory;
    target: number;
    inspected?: ((preview: ContentPreview) => void) | undefined;
  }) => {
    if (active.current) {
      return;
    }
    const inspecting = command.type === "inspect";

    const editing = !inspecting && command.type !== "read";
    if (!inspecting) {
      setOperation(editing ? "write" : "read");
    }
    const done = Promise.withResolvers<boolean>();
    completion.current = done.promise;
    const worker =
      workerRef.current ??
      new Worker(
        new URL("../../../workers/pdf-content-worker.ts", import.meta.url),
        { type: "module" },
      );
    workerRef.current = worker;
    const listeners = new AbortController();
    const dispose = () => {
      clearTimeout(timer);
      listeners.abort();
      completion.current = null;
      done.resolve(false);
      active.current = null;
    };
    const finish = (reply: EditReply) => {
      if (active.current !== dispose) {
        return;
      }
      done.resolve(!editing || reply.type === "changed");
      dispose();
      setOperation("idle");
      switch (reply.type) {
        case "failed":
          worker.terminate();
          workerRef.current = null;
          if (inspecting) {
            setInspection({ type: "failed" });
          } else {
            notifyUserProblem("expected", t("failed"));
          }
          return;
        case "blocked":
          setInspection({ type: "blocked" });
          return;
        case "ready":
          setPage(reply.preview.page);
          setInspection(reply);
          inspected?.(reply.preview);
          return;
        case "line":
          setDraft({
            bounds: reply.bounds,
            angle: reply.angle,
            text: reply.run.text,
            original: reply.run,
            style: reply.run,
          });
          return;
        case "changed": {
          const next = recordEdit(current, {
            bytes: reply.bytes,
            page: target,
          });
          setDraft(null);
          setHistory(next);
          setInspection({ type: "ready", preview: reply.preview });
          onCommit(reply.bytes);
          return;
        }
      }
    };
    const timer = setTimeout(
      () => finish({ type: "failed" }),
      WORKER_TIMEOUT_MS,
    );
    active.current = dispose;
    listen(worker, listeners.signal, finish);
    const request = {
      bytes: current.present.bytes,
      page: target,
      command,
    } satisfies EditRequest;
    worker.postMessage(request, []);
  };
  useMountEffect(() => () => {
    active.current?.();
    workerRef.current?.terminate();
    workerRef.current = null;
  });
  const navigate = (target: number, next = history) => {
    if (active.current || draft) {
      return;
    }
    setHistory(next);
    setPage(target);
    setInspection({ type: "loading" });
    send({ command: { type: "inspect" }, current: next, target });
  };
  return {
    page,
    inspection,
    draft,
    updateDraft: setDraft,
    pending: operation !== "idle",
    dirty,
    run: (command: ContentCommand) => {
      if (active.current) {
        return;
      }
      send({ command, current: history, target: page });
    },
    bytes: history.present.bytes,
    history,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    completion,
    inspect: (target: number, inspected: (preview: ContentPreview) => void) => {
      if (active.current || draft) {
        return;
      }
      if (inspection.type === "ready" && page === target) {
        inspected(inspection.preview);
        return;
      }
      setPage(target);
      setInspection({ type: "loading" });
      send({
        command: { type: "inspect" },
        current: history,
        target,
        inspected,
      });
    },
    read: (
      target: number,
      command: Extract<ContentCommand, { type: "read" }>,
    ) => {
      send({ command, current: history, target });
    },
    step: (direction: "undo" | "redo") => {
      const next = stepHistory(history, direction);
      if (next !== history && !active.current && !draft) {
        onCommit(next.present.bytes);
        navigate(
          direction === "undo" ? history.present.page : next.present.page,
          next,
        );
      }
    },
  };
};
