import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";

import {
  NOT_YET_OWNED_KINDS,
  OWN_PATH_KINDS,
} from "@/api/lib/ai-execution/local-run-backlog";
import { ACTION_DESKTOP_PATHS } from "@/api/lib/rate-limit/action-desktop-paths";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";

// The contract cannot name the API's action kinds, so the list is held to them
// here.
OWNED_COMPLETION_KINDS satisfies readonly ActionKind[];
OWN_PATH_KINDS satisfies readonly { kind: ActionKind }[];

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");
/** The owner's modules: the completion, and the door for a member's action. */
const OWNER_IMPORTS = [
  "@/api/lib/ai-execution/customer-completion",
  "@/api/lib/ai-execution/member-action",
];
const importsOwner = (source: string) =>
  OWNER_IMPORTS.some((specifier) => source.includes(`"${specifier}"`));
/** Decides where an action runs, for the owner and for callers that ask first. */
const PLACE_IMPORT = "@/api/lib/ai-execution/action-place";
const goesThroughOwner = (source: string) =>
  importsOwner(source) || source.includes(`"${PLACE_IMPORT}"`);
const MODEL_HELPER_CALL =
  /\b(?:generateTanStackTextForTask|generateTanStackObjectForTask|streamTanStackTextForTask|streamTanStackObjectForTask)\(/u;
/**
 * The one call an owned kind's file may make itself: its cloud generation,
 * handed to the owner as the fallback it answers with and forwarding only
 * the owner's options.
 */
const CLOUD_HANDOFF =
  /\bgenerate(?:Text|Object):\s*async\s*\((\w+)\)\s*=>\s*await\s+generateTanStack(?:Text|Object)ForTask\(\1\)/gu;
/** Refuse on the cloud alone, before the owner could ask the computer. */
const CLOUD_CHECKS =
  /\b(?:requireTanStackAIAvailableForTask|orgAIConfigStatusError|isModelSelectionAvailableForTask)\b/u;
/** Serve cloud-only work as well, and refuse only that this way. */
const ALSO_CLOUD_ONLY = [
  // Every handler's admission: an owned kind takes the owner's own check.
  "lib/api-handlers.ts",
  // Automated flows, which act for no member.
  "lib/flows/flow-executor.ts",
];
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
  "report-export.background": ["lib/docx/ai-field-generator.ts"],
  "templates.fill": ["lib/docx/ai-field-generator.ts"],
  "templates.suggest-fields": ["lib/templates/suggest-template-fields.ts"],
  "properties.suggest-prompt": ["lib/properties/column-prompt-suggestion.ts"],
  "versions.summarize": ["lib/ai-change-summary.ts"],
  "search.refine": ["handlers/search/ai.ts"],
  "search.summarize": ["handlers/search/ai.ts"],
};

/** Every production source file of the API, with the action kinds it names. */
const productionFiles = () =>
  [...new Bun.Glob("**/*.ts").scanSync({ cwd: SOURCE_ROOT })]
    .filter(
      (file) =>
        !file.endsWith(".test.ts") && !file.split("/").includes("tests"),
    )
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
    });

const declaringFiles = () =>
  productionFiles().filter(({ kinds }) => kinds.size > 0);

describe("which action kinds go through the customer completion owner", () => {
  test("every owned kind is a completion a member's computer can run", () => {
    for (const kind of OWNED_COMPLETION_KINDS) {
      expect({ kind, mode: ACTION_DESKTOP_PATHS[kind].mode }).toEqual({
        kind,
        mode: "completion",
      });
    }
  });

  // The `local-run-backlog` ratchet keeps the listed kinds from growing, so a
  // new completion or agent kind ships owned.
  test("every kind a computer can serve is on exactly one list: owned, run by its own path, or on the backlog", () => {
    expect(
      Object.entries(ACTION_DESKTOP_PATHS)
        .filter(([, { mode }]) => mode !== "none")
        .map(([kind]) => kind)
        .toSorted(),
    ).toEqual(
      [
        ...OWNED_COMPLETION_KINDS,
        ...OWN_PATH_KINDS.map(({ kind }) => kind),
        ...NOT_YET_OWNED_KINDS,
      ].toSorted(),
    );
    expect([...NOT_YET_OWNED_KINDS]).toEqual(NOT_YET_OWNED_KINDS.toSorted());
  });

  test.each(OWN_PATH_KINDS)(
    "$kind reaches the computer where its list says, in $file",
    ({ file, call }) => {
      const source = readFileSync(path.join(SOURCE_ROOT, file), "utf-8");
      expect(source).toContain(`${call}(`);
    },
  );

  test("an owned kind's admitting file reaches models only through the owner", () => {
    const files = declaringFiles();
    const owned = new Set<string>(OWNED_COMPLETION_KINDS);
    const offending = files
      .filter(({ kinds }) => [...kinds].some((kind) => owned.has(kind)))
      .filter(
        ({ source }) =>
          !importsOwner(source) ||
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
          !importsOwner(source) ||
          MODEL_HELPER_CALL.test(source.replaceAll(CLOUD_HANDOFF, ""))
        );
      })
      .toSorted();
    expect(offending).toEqual([]);
  });

  // The `cloud-model-availability` ownership row lists who may make this check
  // for work only a cloud model does; that list can never excuse these files.
  test("no file that admits an owned kind or goes through the owner refuses on the cloud alone", () => {
    const owned = new Set<string>(OWNED_COMPLETION_KINDS);
    const offending = productionFiles()
      .filter(
        ({ source, kinds }) =>
          goesThroughOwner(source) ||
          [...kinds].some((kind) => owned.has(kind)),
      )
      .filter(({ source }) => CLOUD_CHECKS.test(source))
      .map(({ file }) => file);
    expect(offending.toSorted()).toEqual(ALSO_CLOUD_ONLY);
  });

  test("a file that generates through the owner admits only owned kinds", () => {
    const owned = new Set<string>(OWNED_COMPLETION_KINDS);
    const unlisted = declaringFiles()
      .filter(({ source }) => importsOwner(source))
      .flatMap(({ file, kinds }) =>
        [...kinds]
          .filter((kind) => !owned.has(kind))
          .map((kind) => `${file}: ${kind}`),
      );
    expect(unlisted).toEqual([]);
  });
});
