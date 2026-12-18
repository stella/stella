import { useRef } from "react";

import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { SKILL_FILE_NAME } from "@stll/skills/format";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

import { toEditorMarkdown } from "@/components/skill-body-markdown";

// File instructions can touch another mounted editor, including a body open
// behind an inspector. A debounced keystroke has no server version yet.
type BufferRequest =
  | {
      type: "check";
      skillId: string;
      before: ReadonlyMap<string, string>;
      paths: ReadonlySet<string>;
    }
  | { type: "adopt"; skillId: string; body: string; updatedAt: string };
const buffers = new EventTarget();
const BUFFER_REQUEST = "skill-buffer-request";
class SkillBufferRequest extends Event {
  readonly request: BufferRequest;
  constructor(request: BufferRequest) {
    super(BUFFER_REQUEST, { cancelable: request.type === "check" });
    this.request = request;
  }
}
export const useSkillFileBuffer = (
  skillId: string,
  path: string,
  source: string,
  adopt?: (text: string, updatedAt: string) => void,
) => {
  const editor = useRef<MarkdownHybridEditorHandle>(null);
  const respond = useLatestCallback((event: Event) => {
    if (
      !(event instanceof SkillBufferRequest) ||
      event.request.skillId !== skillId
    ) {
      return;
    }
    const { request } = event;
    if (request.type === "adopt") {
      if (path === SKILL_FILE_NAME) {
        adopt?.(toEditorMarkdown(request.body), request.updatedAt);
      }
      return;
    }
    if (!request.paths.has(path)) {
      return;
    }
    const stored = request.before.get(path) ?? "";
    // Only the Markdown editor works on text without frontmatter.
    const expected =
      editor.current || path === SKILL_FILE_NAME
        ? toEditorMarkdown(stored)
        : stored;
    if ((editor.current?.currentMarkdown() ?? source) !== expected) {
      event.preventDefault();
    }
  });
  useMountEffect(() => {
    buffers.addEventListener(BUFFER_REQUEST, respond);
    return () => {
      buffers.removeEventListener(BUFFER_REQUEST, respond);
    };
  });
  return editor;
};
export const matchesSkillBuffers = (
  skillId: string,
  before: ReadonlyMap<string, string>,
  paths: ReadonlySet<string>,
) =>
  buffers.dispatchEvent(
    new SkillBufferRequest({ type: "check", skillId, before, paths }),
  );

export const adoptReviewedBody = (
  skillId: string,
  body: string,
  updatedAt: string,
) => {
  buffers.dispatchEvent(
    new SkillBufferRequest({ type: "adopt", skillId, body, updatedAt }),
  );
};
