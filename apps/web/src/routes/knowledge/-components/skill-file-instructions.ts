import { useState } from "react";

import { createStore, type StoreApi, useStore } from "zustand";

import type { SkillState } from "@stll/api-contract";
import { SKILL_FILE_NAME } from "@stll/skills/format";
import { useLayoutSyncEffect } from "@stll/ui/effects";

import type { SkillFileContext } from "@/components/ai-suggestions/skill-file-composer";
import type { SkillReading } from "@/components/inspector/skill-history/skill-history.logic";
import type { useSkillView } from "@/components/inspector/skill-history/use-skill-view";

type InstructionDraft = { text: string };
type InstructionsByFile = ReadonlyMap<string, InstructionDraft>;
type FileInstructions = Record<SkillState, InstructionsByFile> & {
  reading: SkillReading | undefined;
};

/**
 * What was typed for the assistant and not sent yet, by file and copy.
 * Resource IDs survive moves, drafts and publishing, so they name the file.
 */
export type SkillFileInstructions = StoreApi<FileInstructions>;

/** A person with one copy to read has one set of texts: the published one. */
const copyOf = ({ reading }: Pick<FileInstructions, "reading">): SkillState =>
  reading === "draft" ? "draft" : "published";

export const createSkillFileInstructions = (): SkillFileInstructions =>
  createStore(() => ({
    draft: new Map(),
    published: new Map(),
    reading: undefined,
  }));

type ReadSkill = {
  /** The files of the copy read; undefined while the answer may be old. */
  files: readonly { id: string }[] | undefined;
  reading: SkillReading | undefined;
};

/** Follows the skill: once one copy is left, so is one text for each file. */
export const followSkill = (
  instructions: SkillFileInstructions,
  { files, reading }: ReadSkill,
) =>
  instructions.setState((current) => {
    const next = { ...current, reading };
    if (reading === "only") {
      // The text on screen wins over one for the same file on the other copy.
      next.published = new Map(
        copyOf(current) === "draft"
          ? [...current.published, ...current.draft]
          : [...current.draft, ...current.published],
      );
      next.draft = new Map();
    }
    if (files === undefined) {
      return next;
    }
    const ids = new Set([SKILL_FILE_NAME, ...files.map(({ id }) => id)]);
    const copy = copyOf(next);
    return {
      ...next,
      [copy]: new Map([...next[copy]].filter(([id]) => ids.has(id))),
    };
  });

/**
 * Held by the skill's page, which never reads the texts: a letter typed renders
 * the open file alone, and they outlast whatever the page shows.
 */
export const useSkillFileInstructions = ({
  detail,
  reading,
}: Pick<
  ReturnType<typeof useSkillView>,
  "detail" | "reading"
>): SkillFileInstructions => {
  const [instructions] = useState(createSkillFileInstructions);
  // A cached copy shown while it is read again may lack the newest files.
  const files =
    detail.isSuccess && detail.fetchStatus === "idle"
      ? detail.data.resources
      : undefined;
  useLayoutSyncEffect(
    () => followSkill(instructions, { files, reading }),
    [files, instructions, reading],
  );
  return instructions;
};

const typeInstruction = (
  instructions: SkillFileInstructions,
  id: string,
  text: string,
) =>
  instructions.setState((current) => {
    const copy = copyOf(current);
    return { [copy]: new Map(current[copy]).set(id, { text }) };
  });

/**
 * An earlier review can finish after its text moved to the other copy or was
 * typed anew, so clearing takes away the very text it was asked to.
 */
const clearInstruction = (
  instructions: SkillFileInstructions,
  sent: InstructionDraft | undefined,
) => {
  const without = (typed: InstructionsByFile) =>
    new Map([...typed].filter(([, draft]) => draft !== sent));
  instructions.setState(({ draft, published }) => ({
    draft: without(draft),
    published: without(published),
  }));
};

/** The unsent text for one file, on the copy the person reads. */
export const useFileInstruction = (
  instructions: SkillFileInstructions,
  id: string,
): NonNullable<SkillFileContext["instruction"]> => {
  const shown = useStore(instructions, (state) => state[copyOf(state)].get(id));
  return [
    shown?.text ?? "",
    (text) =>
      text === ""
        ? clearInstruction(instructions, shown)
        : typeInstruction(instructions, id, text),
  ];
};
