import { useRef } from "react";

import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { SKILL_FILE_NAME } from "@stll/skills/format";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

import { toEditorMarkdown } from "@/components/skill-body-markdown";

// File instructions can touch another mounted editor, including a body open
// behind an inspector. A debounced keystroke has no server version yet.
type BufferState = {
  skillId: string;
  path: string;
  text: string;
  adopt?: ((text: string, updatedAt: string) => void) | undefined;
};
const buffers = new Set<() => BufferState>();
export const useSkillFileBuffer = (
  skillId: string,
  path: string,
  source: string,
  adopt?: BufferState["adopt"],
) => {
  const editor = useRef<MarkdownHybridEditorHandle>(null);
  const read = useLatestCallback(() => ({
    skillId,
    path,
    text: editor.current?.currentMarkdown() ?? source,
    adopt,
  }));
  useMountEffect(() => {
    buffers.add(read);
    return () => {
      buffers.delete(read);
    };
  });
  return editor;
};
export const matchesSkillBuffers = (
  skillId: string,
  before: ReadonlyMap<string, string>,
  paths: ReadonlySet<string>,
) => {
  for (const read of buffers) {
    const buffer = read();
    if (
      buffer.skillId === skillId &&
      paths.has(buffer.path) &&
      buffer.text !== toEditorMarkdown(before.get(buffer.path) ?? "")
    ) {
      return false;
    }
  }
  return true;
};
export const adoptReviewedBody = (
  skillId: string,
  body: string,
  updatedAt: string,
) => {
  for (const read of buffers) {
    const buffer = read();
    if (buffer.skillId === skillId && buffer.path === SKILL_FILE_NAME) {
      buffer.adopt?.(toEditorMarkdown(body), updatedAt);
    }
  }
};
