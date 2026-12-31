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
  initialPage: number;
  onDirtyChange: (dirty: boolean) => void;
};
type Inspection =
  | { type: "loading" | "blocked" | "failed" }
  | { type: "ready"; preview: ContentPreview };
const WORKER_TIMEOUT_MS = 30_000;

export const usePDFContentSession = ({
  bytes,
  initialPage,
  onDirtyChange,
}: SessionOptions) => {
  const t = useTranslations("workspaces.pdf.contentEditor");
  const [history, setHistory] = useState<ContentHistory>({
    past: [],
    present: { bytes, page: initialPage },
    future: [],
  });
  const [page, setPage] = useState(initialPage);
  const [inspection, setInspection] = useState<Inspection>({ type: "loading" });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState(false);
  const workerRef = useRef<Worker | null>(null);
  const active = useRef<(() => void) | null>(null);
  const dirty = history.present.bytes !== bytes;
  const updateDraft = (next: Draft | null) => {
    setDraft(next);
    onDirtyChange(dirty || (next !== null && draftChanged(next)));
  };

  const send = ({
    command,
    current,
    target,
    after,
  }: {
    command: ContentCommand;
    current: ContentHistory;
    target: number;
    after?: ((bytes: Uint8Array) => void) | undefined;
  }) => {
    if (active.current) {
      return;
    }
    const inspecting = command.type === "inspect";

    const editing = !inspecting && command.type !== "read";
    if (editing) {
      onDirtyChange(true);
    }
    const worker =
      workerRef.current ??
      new Worker(
        new URL(
          "../../../../../../workers/pdf-content-worker.ts",
          import.meta.url,
        ),
        { type: "module" },
      );
    workerRef.current = worker;
    const listeners = new AbortController();
    const dispose = () => {
      clearTimeout(timer);
      listeners.abort();
      active.current = null;
    };
    const finish = (reply: EditReply) => {
      if (active.current !== dispose) {
        return;
      }
      dispose();
      setPending(false);
      if (editing && reply.type !== "changed") {
        onDirtyChange(dirty || (draft !== null && draftChanged(draft)));
      }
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
          return;
        case "line":
          updateDraft({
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
          onDirtyChange(true);
          setInspection({ type: "ready", preview: reply.preview });
          after?.(reply.bytes);
          return;
        }
      }
    };
    const timer = setTimeout(
      () => finish({ type: "failed" }),
      WORKER_TIMEOUT_MS,
    );
    active.current = dispose;
    worker.addEventListener(
      "message",
      ({ data }: MessageEvent<EditReply>) => finish(data),
      { signal: listeners.signal },
    );
    worker.addEventListener("error", () => finish({ type: "failed" }), {
      signal: listeners.signal,
    });
    worker.addEventListener("messageerror", () => finish({ type: "failed" }), {
      signal: listeners.signal,
    });
    worker.postMessage(
      {
        bytes: current.present.bytes,
        page: target,
        command,
      } satisfies EditRequest,
      [],
    );
  };
  useMountEffect(() => {
    send({ command: { type: "inspect" }, current: history, target: page });
    return () => {
      active.current?.();
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  });
  const navigate = (target: number, next = history) => {
    if (active.current || draft) {
      return;
    }
    setHistory(next);
    setPage(target);
    onDirtyChange(next.present.bytes !== bytes);
    setInspection({ type: "loading" });
    send({ command: { type: "inspect" }, current: next, target });
  };
  return {
    page,
    inspection,
    draft,
    updateDraft,
    pending,
    dirty,
    run: (command: ContentCommand, after?: (bytes: Uint8Array) => void) => {
      if (active.current) {
        return;
      }
      setPending(true);
      send({ command, current: history, target: page, after });
    },
    bytes: history.present.bytes,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    goTo: (target: number) => navigate(target),
    step: (direction: "undo" | "redo") => {
      const next = stepHistory(history, direction);
      if (next !== history) {
        navigate(
          direction === "undo" ? history.present.page : next.present.page,
          next,
        );
      }
    },
  };
};
