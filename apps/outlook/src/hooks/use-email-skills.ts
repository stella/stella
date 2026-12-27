import { useRef, useState } from "react";

import { Result } from "better-result";

import type { OutlookAISkill } from "@stll/api-contract/outlook-ai";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { readEmailSkills } from "@/api";

export type EmailSkillsState =
  | { type: "loading" }
  | { type: "failed" }
  | { skills: OutlookAISkill[]; type: "ready" };

type Read = {
  state: Exclude<EmailSkillsState, { type: "loading" }>;
  workspaceId: string | null;
};

/** Mounted only while the list is visible. Recheck access on every open. */
export const useEmailSkills = (workspaceId: string | null) => {
  const [read, setRead] = useState<Read | null>(null);
  const loadSequence = useRef(0);

  const load = useLatestCallback(async () => {
    const sequence = ++loadSequence.current;
    const result = await Result.tryPromise(
      async () => await readEmailSkills(workspaceId),
    );
    if (sequence !== loadSequence.current) {
      return;
    }
    setRead({
      state: Result.isOk(result)
        ? { skills: result.value, type: "ready" }
        : { type: "failed" },
      workspaceId,
    });
  });

  useExternalSyncEffect(() => {
    void load();
    return () => {
      loadSequence.current += 1;
    };
  }, [load, workspaceId]);

  const state: EmailSkillsState =
    read?.workspaceId === workspaceId ? read.state : { type: "loading" };
  return {
    reload: () => {
      setRead(null);
      void load();
    },
    state,
  };
};
