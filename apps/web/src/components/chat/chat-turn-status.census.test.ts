import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { sourceFileIndex } from "@stll/scripts/src/source-file-index";
import {
  type ParsedSource,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

const SOURCE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OWNER = "components/chat/chat-turn-status.tsx";
const CHAT_SOURCE_PATH = /^(?:components|features)\/chat\//u;
const ALLOWED_NON_TURN_LOADERS = {
  "components/chat/ask-user-card.tsx": "submitting a user answer",
  "components/chat/chat-composer-dictation.tsx":
    "dictation transcription action",
  "components/chat/chat-consult-card.tsx": "multi-model consult worker action",
  "components/chat/chat-image-attachment.tsx":
    "an opened image preview loading its picture",
  "components/chat/chat-message-actions-menu.tsx": "export action",
  "components/chat/chat-prompt-improve-button.tsx": "prompt rewrite action",
  "components/chat/connect-connector-card.tsx": "connector authorization",
  "components/chat/generated-files-card.tsx": "generated file download action",
  "components/chat/local-run-question-card.tsx": "submitting a user answer",
  "components/chat/message-export-menu.tsx": "message export action",
  "components/chat/needs-matter-card.tsx": "matter creation action",
  "components/chat/request-secret-card.tsx": "secret submission action",
  "components/chat/side-panel-chat-status.tsx": "side-panel connection status",
  "components/chat/spawn-subagents-card.tsx": "subagent action",
  "components/chat/tool-approval-card.tsx": "approval submission action",
  "features/chat/components/chat-title-rename.tsx": "title rename action",
} as const;

// Computed props cannot prove the absence of a running mark. Require explicit
// settled literals outside the live owner and independently scoped actions.
const runningMarkIn = ({
  program,
  sourceText: source,
}: Pick<ParsedSource, "program" | "sourceText">) => {
  const names = new Set(["StatusMark"]);
  walk(program, (node) => {
    if (node.type !== "ImportSpecifier") {
      return;
    }
    const imported =
      node.imported.type === "Identifier"
        ? node.imported.name
        : node.imported.value;
    if (imported === "StatusMark") {
      names.add(node.local.name);
    }
  });
  let found = false;
  walk(program, (node) => {
    if (
      node.type !== "JSXOpeningElement" ||
      !names.has(source.slice(node.name.start, node.name.end))
    ) {
      return;
    }
    const status = node.attributes.find(
      (prop) =>
        prop.type === "JSXAttribute" &&
        source.slice(prop.name.start, prop.name.end) === "status",
    );
    if (
      status?.type !== "JSXAttribute" ||
      status.value?.type !== "Literal" ||
      typeof status.value.value !== "string" ||
      !["done", "failed", "pending"].includes(status.value.value) ||
      node.attributes.some((prop) => prop.type === "JSXSpreadAttribute")
    ) {
      found = true;
    }
  });
  return found;
};

const hasPotentialRunningMark = (source: string) =>
  runningMarkIn(parseSource("status.tsx", source));

test("detects literal, computed, aliased, and spread running marks", () => {
  for (const source of [
    '<StatusMark status="running" />',
    "<StatusMark status={status} />",
    '<StatusMark status={active ? "running" : "done"} />',
    "<StatusMark {...props} />",
    'import { StatusMark as Mark } from "@stll/ui/status-mark"; const row = <Mark status={status} />;',
  ]) {
    expect(hasPotentialRunningMark(source)).toBe(true);
  }
  for (const status of ["done", "failed", "pending"]) {
    expect(hasPotentialRunningMark(`<StatusMark status="${status}" />`)).toBe(
      false,
    );
  }
});

test("the turn status owner is the only turn loader", () => {
  const files = sourceFileIndex(SOURCE_ROOT).filter(({ relativePath }) =>
    CHAT_SOURCE_PATH.test(relativePath),
  );
  const owner = files.find(({ relativePath }) => relativePath === OWNER);
  expect(owner).toBeDefined();
  const violations: string[] = [];
  for (const file of files) {
    const { relativePath, sourceText } = file;
    if (/\.test\.tsx?$/u.test(relativePath)) {
      continue;
    }
    const ownsLiveIndicator =
      sourceText.includes("@stll/ui/loader") ||
      runningMarkIn(file.sourceFile()) ||
      sourceText.includes("animate-spin");
    if (
      ownsLiveIndicator &&
      relativePath !== OWNER &&
      !(relativePath in ALLOWED_NON_TURN_LOADERS)
    ) {
      violations.push(relativePath);
    }
  }
  expect(violations).toEqual([]);
  expect(owner?.sourceText).toContain("data-turn-live-status");
});

test("every chat that shows a transcript says when it needs the member", () => {
  // `Conversation` is a log, which reads what is added to it; elsewhere only
  // the announcer does.
  const silent = sourceFileIndex(SOURCE_ROOT).flatMap(
    ({ relativePath, sourceText }) =>
      /<ChatThreadMessages\s+[a-z{]/u.test(sourceText) &&
      !relativePath.startsWith("routes/dev/") &&
      !/\.test\.tsx?$/u.test(relativePath) &&
      relativePath !== "components/chat/chat-thread-dom-page.tsx" &&
      !/<(?:Conversation|ChatTurnAnnouncer)\b/u.test(sourceText)
        ? [relativePath]
        : [],
  );
  expect(silent).toEqual([]);
});
