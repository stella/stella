import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";

import { useMountEffect } from "@stll/ui/effects";

import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";
import {
  classifyMatterFailure,
  useCreateWorkspace,
} from "@/lib/workspaces/mutations";
import { workspacesKeys } from "@/lib/workspaces/queries";

import {
  type MatterPreview,
  type MatterResult,
  runMatterImport,
} from "./matter-import.logic";

export const useMatterBatch = (
  preview: MatterPreview[],
  reviewLinked: (completed: MatterResult[]) => Promise<void>,
) => {
  const once = useSingleFlight();
  const queryClient = useQueryClient();
  const batch = useRef<AbortController | null>(null);
  const create = useCreateWorkspace({
    refresh: "manual",
    getSignal: () => batch.current?.signal,
  });
  const [progress, setProgress] = useState<number | null>(null);
  const [results, setResults] = useState<MatterResult[] | null>(null);
  useMountEffect(() => () => batch.current?.abort());

  const start = async () => {
    if (batch.current) {
      return;
    }
    const controller = new AbortController();
    batch.current = controller;
    setProgress(0);
    const completed = await runMatterImport({
      preview,
      signal: controller.signal,
      create: create.mutateAsync,
      classifyFailure: classifyMatterFailure,
      onProgress: setProgress,
    });
    if (preview.some((row) => row.status === "ready")) {
      await queryClient.invalidateQueries({ queryKey: workspacesKeys.all });
    }
    if (!controller.signal.aborted) {
      await reviewLinked(completed);
    }
    setResults(completed);

    setProgress(null);
  };
  const running = progress !== null;
  const interrupted = results?.some(
    (row) => row.status === "pending" || row.status === "unconfirmed",
  );

  const cancel = () => batch.current?.abort();
  return {
    progress,
    running,
    interrupted,
    results,
    start: () => {
      detached(once.run(start), "matter-import.start");
    },
    cancel,
  };
};
