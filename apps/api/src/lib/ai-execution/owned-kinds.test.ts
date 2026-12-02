import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  NOT_YET_OWNED_KINDS,
  OWNED_COMPLETION_KINDS,
} from "@/api/lib/ai-execution/owned-kinds";
import { ACTION_DESKTOP_PATHS } from "@/api/lib/rate-limit/action-desktop-paths";

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");
const OWNER_IMPORT = "@/api/lib/ai-execution/customer-completion";
const MODEL_HELPER_CALL =
  /\b(?:generateTanStackTextForTask|generateTanStackObjectForTask|streamTanStackTextForTask|streamTanStackObjectForTask)\(/u;
/**
 * The one call an owned kind's file may make itself: its cloud generation,
 * handed to the owner as the fallback it answers with and forwarding only
 * the owner's options.
 */
const CLOUD_HANDOFF =
  /\bgenerate(?:Text|Object):\s*async\s*\((\w+)\)\s*=>\s*await\s+generateTanStack(?:Text|Object)ForTask\(\1\)/gu;
const ACTION_KIND_DECLARATION = /actionKind:\s*"([a-z0-9./-]+)"/gu;

/**
 * Where an owned kind's model call is made when the file that admits it does
 * not make it itself: a shared helper its handlers call.
 */
const SHARED_CALL_SITES: Readonly<
  Partial<Record<(typeof OWNED_COMPLETION_KINDS)[number], readonly string[]>>
> = {
  "email.ask": ["handlers/ai/email-generation.ts"],
  "email.draft-reply": ["handlers/ai/email-generation.ts"],
  "email.summarize": ["handlers/ai/email-generation.ts"],
};

/** Every production source file of the API, with the action kinds it names. */
const declaringFiles = () =>
  [...new Bun.Glob("**/*.ts").scanSync({ cwd: SOURCE_ROOT })]
    .filter((file) => !file.endsWith(".test.ts") && !file.includes("/tests/"))
    .map((file) => {
      const source = readFileSync(path.join(SOURCE_ROOT, file), "utf-8");
      return {
        file,
        source,
        kinds: new Set(
          [...source.matchAll(ACTION_KIND_DECLARATION)].map(
            (match) => match[1] ?? "",
          ),
        ),
      };
    })
    .filter(({ kinds }) => kinds.size > 0);

describe("which action kinds go through the customer completion owner", () => {
  test("every owned kind is a completion a member's computer can run", () => {
    for (const kind of OWNED_COMPLETION_KINDS) {
      expect({ kind, mode: ACTION_DESKTOP_PATHS[kind].mode }).toEqual({
        kind,
        mode: "completion",
      });
    }
  });

  // The backlog only shrinks: a new completion or agent kind ships owned, or
  // joins this list in a reviewed diff; an owned kind leaves it.
  test("pins the kinds a computer can serve that do not go through it yet", () => {
    expect([...NOT_YET_OWNED_KINDS].toSorted()).toEqual([
      "bilingual.background",
      "bilingual.prepare",
      "bilingual.start",
      "billing.activity-drafts",
      "case-law.analysis",
      "case-law.research-answers",
      "case-law.search-expand",
      "case-law.search-refine",
      "cells.translate",
      "chat.background",
      "chat.generate-thread-title",
      "chat.improve-prompt",
      "chat.send",
      "chat.span-edit",
      "chat.suggest-thread-title",
      "chat.suggested-prompts",
      "chat.table-chart",
      "chat.thread-recap",
      "clauses.rewrite",
      "contacts.extract-power-of-attorney",
      "dictation.cleanup",
      "document-reviews.background",
      "document-reviews.parties",
      "document-reviews.propose-positions",
      "document-reviews.start",
      "document-translation.background",
      "document-translation.start",
      "documents.bounding-boxes",
      "documents.scan-deadlines",
      "documents.suggest-name",
      "editor.autocomplete",
      "entities.suggest-placements",
      "flow.background",
      "flow.start",
      "list-fact-extraction.background",
      "list-fact-extraction.start",
      "list-verification.background",
      "list-verification.recheck",
      "list-verification.start",
      "playbooks.derive-ask",
      "properties.preview",
      "properties.suggest-prompt",
      "report-export.background",
      "report-export.start",
      "search.refine",
      "search.summarize",
      "skills.draft-from-chat",
      "skills.generate-draft",
      "skills.propose-from-comments",
      "skills.rewrite-resource",
      "skills.suggest-improvements",
      "templates.fill",
      "templates.prefill",
      "templates.suggest-fields",
      "versions.summarize",
      "workflow.background",
      "workflow.start",
    ]);
  });

  test("an owned kind's admitting file reaches models only through the owner", () => {
    const files = declaringFiles();
    const owned = new Set<string>(OWNED_COMPLETION_KINDS);
    const offending = files
      .filter(({ kinds }) => [...kinds].some((kind) => owned.has(kind)))
      .filter(
        ({ source }) =>
          !source.includes(OWNER_IMPORT) ||
          MODEL_HELPER_CALL.test(source.replaceAll(CLOUD_HANDOFF, "")),
      )
      .map(({ file }) => file);
    expect(offending).toEqual([]);
    // Each owned kind is admitted somewhere this scan reads.
    for (const kind of OWNED_COMPLETION_KINDS) {
      expect({
        kind,
        admitted: files.some(({ kinds }) => kinds.has(kind)),
      }).toEqual({ kind, admitted: true });
    }
  });

  test("an owned kind's shared call site reaches models only through the owner", () => {
    const offending = [...new Set(Object.values(SHARED_CALL_SITES).flat())]
      .filter((file) => {
        const source = readFileSync(path.join(SOURCE_ROOT, file), "utf-8");
        return (
          !source.includes(OWNER_IMPORT) ||
          MODEL_HELPER_CALL.test(source.replaceAll(CLOUD_HANDOFF, ""))
        );
      })
      .toSorted();
    expect(offending).toEqual([]);
  });

  test("a file that goes through the owner admits only owned kinds", () => {
    const owned = new Set<string>(OWNED_COMPLETION_KINDS);
    const unlisted = declaringFiles()
      .filter(({ source }) => source.includes(OWNER_IMPORT))
      .flatMap(({ file, kinds }) =>
        [...kinds]
          .filter((kind) => !owned.has(kind))
          .map((kind) => `${file}: ${kind}`),
      );
    expect(unlisted).toEqual([]);
  });
});
