import { Glob } from "bun";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

import { publicCountriesFor } from "@stll/api-contract/public-country-capability";

import { COUNTRIES_WITHOUT_TEXT_GAPS } from "@/api/handlers/legislation/text-gap-refusal";
import { withEuLegislation } from "@/api/tests/helpers/eu-legislation-capability";

/**
 * Answers that do not take every mark of missing text into account, each
 * accepted until a country with marks opens. `readers` are the modules to
 * change; an entry goes when its answer says what the text cannot tell.
 */
const ACCEPTED = [
  {
    name: "comparison of two wordings",
    reason: "a provision beside missing text reads as added or removed",
    readers: [
      "apps/web/src/features/statutes/components/statute-compare-view.tsx",
      "apps/web/src/features/statutes/statute-compare.ts",
      "apps/web/src/features/statutes/statute-comparison-adapter.ts",
      "packages/legal-ast/src/statute-diff-marks.ts",
    ],
  },
  {
    name: "timeline of a provision",
    reason:
      "compares two wordings without their marks, so missing text is drawn as removed or added",
    readers: ["packages/mcp-apps/src/statute-timeline/model.ts"],
  },
  {
    name: "watch on the laws of a skill",
    reason:
      "a wording that may be in missing text is passed over as if there were none, and no change is reported",
    readers: [
      "apps/api/src/lib/agent-skills/law-history.ts",
      "apps/api/src/lib/agent-skills/citations.ts",
    ],
  },
  {
    name: "excerpt of a search",
    reason: "a bare sign stands where words are missing",
    readers: ["apps/api/src/handlers/legislation/search-response.ts"],
  },
  {
    name: "cited provision",
    reason: "only marks as wide as the act or a part keep absence open",
    readers: ["apps/api/src/handlers/legislation/provision-preview.ts"],
  },
  {
    name: "history of a provision",
    reason: "only marks as wide as the act or a part keep absence open",
    readers: [
      "apps/api/src/handlers/legislation/provision-history.ts",
      "apps/api/src/handlers/legislation/provision-wording-change.ts",
      "apps/web/src/features/statutes/provision-version-runs.logic.ts",
      "apps/web/src/features/statutes/components/provision-version-menu.tsx",
    ],
  },
  {
    name: "tools that read a provision",
    reason: "only marks as wide as the act or a part keep absence open",
    readers: [
      "apps/api/src/mcp/legislation-tools.ts",
      "apps/api/src/mcp/decision-reader-tools.ts",
    ],
  },
  {
    name: "provisions and citations of a library",
    reason: "only marks as wide as the act or a part keep absence open",
    readers: [
      "apps/api/src/lib/library/act-provisions.ts",
      "apps/api/src/lib/library/extract-citations.ts",
      "apps/api/src/lib/library/stated-citations.ts",
      "apps/web/src/features/library/components/stated-links-report.tsx",
      "packages/api-contract/src/library-markdown.ts",
    ],
  },
  {
    name: "provisions a matter links",
    reason: "only marks as wide as the act or a part keep absence open",
    readers: [
      "apps/api/src/lib/legal-search/legislation-matter-link-provisions.ts",
      "apps/api/src/lib/workspaces/deadlines/operations.ts",
    ],
  },
  {
    name: "resolver of a citation",
    reason:
      "a number two acts share, and a provision filed under another act, are not looked for among the marks",
    readers: ["apps/api/src/handlers/legal-resolve/law.ts"],
  },
  {
    name: "counts of changes between wordings",
    reason: "missing text counts as a change",
    readers: [
      "apps/api/src/lib/legal-search/legislation-version-changes.ts",
      "apps/api/src/lib/legal-search/statute-comparison-adapter.ts",
      "apps/web/src/features/statutes/components/statute-version-changes.logic.ts",
      "apps/web/src/features/statutes/components/statute-version-changes.tsx",
      "packages/legal-ast/src/statute-compare.ts",
    ],
  },
  {
    name: "step of a chat",
    reason: "says that nothing matched, without the marks",
    readers: ["apps/api/src/handlers/chat/tools/execute/chat-step-ledger.ts"],
  },
  {
    name: "whole text without its structure",
    reason:
      "a structure that could not be read is answered as one without marks",
    readers: [
      "apps/api/src/handlers/legislation/get.ts",
      "apps/api/src/mcp/compat-corpus.ts",
      "apps/web/src/features/statutes/components/statute-text.tsx",
    ],
  },
  {
    name: "card, chip and embedded view of a cited provision",
    reason: "a mark in the provision's own heading is not shown",
    readers: [
      "apps/api/src/lib/legal-search/legislation-provision-preview.ts",
      "apps/web/src/features/case-law/components/case-viewer/provision-reference-chip.tsx",
      "packages/decision-reader/src/provision-card.logic.ts",
      "packages/mcp-apps/src/decision-reader/view.tsx",
    ],
  },
] as const satisfies readonly {
  name: string;
  reason: string;
  readers: readonly string[];
}[];

/**
 * Accepted modules the scan below cannot find: they take an answer that no
 * longer names the marks, over HTTP or as a status, and put it into words.
 * Each is held beside the module that answers it, so an entry ends only once
 * both were looked at; null where the module answers by itself.
 */
const HELD_BY_HAND: Record<string, string | null> = {
  "apps/api/src/handlers/chat/tools/execute/chat-step-ledger.ts": null,
  "apps/api/src/handlers/legislation/get.ts": null,
  "apps/api/src/handlers/legislation/provision-wording-change.ts":
    "apps/api/src/handlers/legislation/provision-history.ts",
  "apps/api/src/handlers/legislation/search-response.ts": null,
  "apps/api/src/lib/agent-skills/citations.ts":
    "apps/api/src/lib/agent-skills/law-history.ts",
  "apps/api/src/lib/library/extract-citations.ts":
    "apps/api/src/lib/library/act-provisions.ts",
  "apps/api/src/lib/library/stated-citations.ts":
    "apps/api/src/lib/library/act-provisions.ts",
  "apps/api/src/lib/workspaces/deadlines/operations.ts":
    "apps/api/src/lib/legal-search/legislation-matter-link-provisions.ts",
  "apps/api/src/mcp/decision-reader-tools.ts": null,
  "apps/web/src/features/library/components/stated-links-report.tsx":
    "apps/api/src/lib/library/stated-citations.ts",
  "apps/web/src/features/statutes/components/provision-version-menu.tsx":
    "apps/api/src/handlers/legislation/provision-history.ts",
  "apps/web/src/features/statutes/components/statute-text.tsx":
    "apps/api/src/handlers/legislation/get.ts",
  "apps/web/src/features/statutes/provision-version-runs.logic.ts":
    "apps/api/src/handlers/legislation/provision-history.ts",
  "packages/api-contract/src/library-markdown.ts":
    "apps/api/src/lib/library/stated-citations.ts",
};

/** Modules that read the marks and lose none of them, and what they do. */
const TAKES_THE_MARKS: Record<string, string> = {
  "apps/api/src/handlers/case-law/provisions/response-schema.ts":
    "shape of an answer",
  "apps/api/src/handlers/case-law/provisions/response.ts": "hands them on",
  "apps/api/src/handlers/chat/active-statute-selection.logic.ts":
    "counts them in the open act and around the passages shown",
  "apps/api/src/handlers/chat/chat-prompt.ts": "says so beside the open act",
  "apps/api/src/handlers/legislation/ingestion.ts": "import",
  "apps/api/src/handlers/legislation/provision-text.ts":
    "gathers them for every reading of a provision",
  "apps/api/src/handlers/legislation/reader-response.ts": "hands them on",
  "apps/api/src/handlers/legislation/revision.ts": "import",
  "apps/api/src/handlers/legislation/text-gap-refusal.ts": "import",
  "apps/api/src/lib/chat/decision-reader-projections.ts": "shape of an answer",
  "apps/api/src/lib/chat/legislation-result-projections.ts":
    "shape of an answer",
  "apps/api/src/lib/legal-search/ingestion-normalization.ts": "import",
  "apps/api/src/lib/legal-search/legal-answer-basis.ts":
    "words the answer about a provision that is not printed",
  "apps/api/src/lib/legal-search/statute-defined-terms.ts":
    "takes no term across a mark; reads Czech and Slovak acts alone",
  "apps/api/src/lib/legal-search/statute-figure-note.ts":
    "looks for raised numbers only",
  "apps/api/src/lib/legal-search/statute-text-gaps.ts": "the words for a model",
  "apps/api/src/lib/legal-search/text-gap-response.ts": "shape of an answer",
  "apps/api/src/mcp/app-browser-contracts.ts": "shape of an answer",
  "apps/api/src/mcp/egress.ts": "states them beside each window of a text",
  "apps/api/src/mcp/legislation-workflow-reference.ts": "explains them",
  "apps/api/src/mcp/reader-annotation-tools.ts":
    "finds a quote across its marker",
  "apps/api/src/mcp/tool-types.ts": "shape of an answer",
  "apps/api/src/mcp/statute-outline.ts": "prints the marker in a heading",
  "apps/api/src/mcp/statute-provision-search.ts":
    "states them beside the matches, and beside none",
  "apps/web/src/components/legal-reader/annotations/reader-copy-text.logic.ts":
    "copies the sentence of a mark",
  "apps/web/src/components/legal-reader/reader-breadcrumb-paths.ts":
    "shortens a mark in the name of a place",
  "apps/web/src/features/statutes/components/provision-history.tsx":
    "shows them beside each wording",
  "apps/web/src/features/statutes/components/provision-wording.tsx":
    "shows them around the wording",
  "apps/web/src/features/statutes/statute-reader-blocks.ts":
    "keeps them in the act's opening lines",
  "apps/web/src/lib/statutes/provision-preview.ts":
    "keeps a provision open that may be in missing text",
  "packages/api-contract/src/statute-version-changes.ts": "shape of an answer",
  "packages/decision-reader/src/cited-provision.tsx":
    "shows what the card's logic gives it",
  "packages/decision-reader/src/reader-outline.ts":
    "shortens a mark in the name of a place",
  "packages/decision-reader/src/reader-types.ts": "shape of an answer",
  "packages/decision-reader/src/table-copy.ts":
    "writes the sign of missing text for every mark in a copied cell",
  "packages/decision-reader/src/text-gap-sentence.tsx":
    "prints the sentence of each mark",
  "packages/legal-ast/src/provision-preview.ts": "decides what is absent",
  "packages/legal-ast/src/statute-list.ts": "keeps them in the lines of a list",
  "packages/mcp-apps/src/decision-reader/controller.ts":
    "hands the preview to the view",
  "packages/mcp-apps/src/decision-reader/embedded-bridge.ts":
    "hands the preview to the view",
  "packages/mcp-apps/src/decision-reader/link-actions.ts": "opens links",
  "packages/mcp-apps/src/decision-reader/model.ts": "reads the answer",
  "packages/mcp-apps/src/statute-timeline/app.tsx":
    "shows what the timeline's model gives it",
  "packages/mcp-apps/src/statute-timeline/parse.ts": "reads the answer",
  "packages/mcp-apps/src/statute-timeline/presentation.tsx":
    "draws the dates of a wording",
};

/** Modules found by the same signs that read no statute, and what they read. */
const READS_NO_STATUTE: Record<string, string> = {
  "apps/desktop/src/activity/ActivitySuggestionCard.tsx": "a time entry",
  "apps/web/src/components/ai-suggestions/review-key-terms.ts": "a contract",
  "apps/web/src/components/skill-changes/compare-file.logic.ts": "a skill",
  "apps/web/src/features/chat/answer-edit/answer-preview.logic.ts":
    "an answer in a chat",
  "apps/web/src/routes/knowledge/-member/skill-build/skill-build-checks.tsx":
    "a skill",
  "packages/case-law-adapters/src/pl-nsa.ts": "a decision",
};

const repository = path.join(import.meta.dir, "..");

/** The exceptions that should have ended, by name, as the lists stand. */
const overdue = () =>
  publicCountriesFor("legislation", "identity").every((country) =>
    COUNTRIES_WITHOUT_TEXT_GAPS.has(country),
  )
    ? []
    : ACCEPTED.map(({ name }) => name);

test("each accepted answer ends before a country with marks opens", async () => {
  expect(overdue()).toEqual([]);
  // The EU stands for any such country.
  expect(
    await withEuLegislation("admitted", async () => overdue()),
  ).toHaveLength(ACCEPTED.length);
});

test("only Czech and Slovak acts come without marks", () => {
  // Listing a third country here would open it with every answer above as it
  // is. Opening any country also asks for a look at the rows already stored:
  // the import refuses marks for these two, and reads nothing stored before.
  expect([...COUNTRIES_WITHOUT_TEXT_GAPS].toSorted()).toEqual(["CZE", "SVK"]);
});

test("each names modules that are there", () => {
  const readers = ACCEPTED.flatMap(({ readers: modules }) => [...modules]);
  expect(
    readers.filter((file) => !existsSync(path.join(repository, file))),
  ).toEqual([]);
});

/** What decides, carries or words missing text, and what compares wordings. */
const MARK_NAMES =
  /\b(?:textGaps|textComplete|otherGaps|gapsAround|wideGapsOf|provisionAbsence|provisionAbsenceAnswer|provisionMiss|GapsAroundLines|APP_PROVISION_[A-Z]+_SCHEMA)\b/u;
const MARK_MODULES =
  /(?:^|\/)(?:text-gap|statute-text-gaps|text-gap-response|review-word-diff|statute-compare|statute-comparison-adapter)(?:\.js)?$/u;
const NOT_A_READER =
  /\.(?:test|test-helper|type-test|gen|d)\.tsx?$|\/(?:generated|tests?)\//u;
const COMMENT = /\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gmu;
const IMPORT = /(?:import|export)\s+[^"';]*?from\s+"(?<from>[^"]+)"/gu;

type Source = { code: string; imports: { from: string }[] };

const sourceOf = (text: string): Source => {
  const code = text.replaceAll(COMMENT, "");
  return {
    code,
    imports: Array.from(code.matchAll(IMPORT), ({ groups }) => ({
      from: groups?.["from"] ?? "",
    })),
  };
};

/** Whether a module reads the marks, or compares wordings that may hold some. */
const readsMarks = ({ code, imports }: Source): boolean =>
  MARK_NAMES.test(code) || imports.some(({ from }) => MARK_MODULES.test(from));

const markReaders = async (): Promise<string[]> => {
  const sources = new Map<string, Source>();
  for await (const file of new Glob("{apps,packages}/*/src/**/*.{ts,tsx}").scan(
    repository,
  )) {
    if (!NOT_A_READER.test(file)) {
      sources.set(
        file,
        sourceOf(await Bun.file(path.join(repository, file)).text()),
      );
    }
  }
  const readers = new Set(
    [...sources].flatMap(([file, source]) =>
      readsMarks(source) ? [file] : [],
    ),
  );
  // An embedded view takes its answer from the module that parses it, and can
  // pass the marks over without naming them.
  const parsers = new Set(
    [...readers].filter((file) =>
      /\bAPP_PROVISION_/u.test(sources.get(file)?.code ?? ""),
    ),
  );
  for (const [file, { imports }] of sources) {
    const takesAnAnswer = imports.some(
      ({ from }) =>
        from.startsWith(".") &&
        ["ts", "tsx"].some((extension) =>
          parsers.has(`${path.join(path.dirname(file), from)}.${extension}`),
        ),
    );
    if (takesAnAnswer) {
      readers.add(file);
    }
  }
  return [...readers].toSorted();
};

test("every module that reads the marks takes them in or is accepted by name", async () => {
  const accepted = new Set<string>(ACCEPTED.flatMap(({ readers }) => readers));
  const named = { ...TAKES_THE_MARKS, ...READS_NO_STATUTE };
  const found = await markReaders();

  expect(
    found.filter((file) => !accepted.has(file) && !Object.hasOwn(named, file)),
    "These modules read marks of missing text, or compare wordings. Say what each does with a mark, or accept it by name until a country with marks opens.",
  ).toEqual([]);
  expect(
    Object.keys(named).filter(
      (file) => accepted.has(file) || !found.includes(file),
    ),
  ).toEqual([]);

  expect(
    [...accepted].filter((file) => !found.includes(file)).toSorted(),
    "The scan does not find these. Hold each by hand beside the module that answers it, and drop it here only when its answer says what the text cannot tell.",
  ).toEqual(Object.keys(HELD_BY_HAND).toSorted());
  for (const [file, source] of Object.entries(HELD_BY_HAND)) {
    const entry = ACCEPTED.find(({ readers }) =>
      readers.some((reader) => reader === file),
    );
    expect(
      source === null ||
        entry?.readers.some((reader) => reader === source) === true,
      `${file} stays accepted beside ${source ?? "itself"}`,
    ).toBe(true);
  }
});

test("a module is found by any sign of the marks, and not by a comment", () => {
  for (const code of [
    'import { provisionAbsence } from "@stll/legal-ast/provision-preview";',
    'import { blockGaps } from "@stll/legal-ast/text-gap";',
    'import type { PlacedGap } from "@stll/legal-ast/text-gap";',
    'import { diffWords } from "@stll/ui/review-word-diff";',
    "const { textComplete } = answer;",
    "answer.textGaps?.here",
    "preview.otherGaps",
  ]) {
    expect(readsMarks(sourceOf(code)), code).toBe(true);
    expect(readsMarks(sourceOf(`// ${code}\n/* ${code} */`)), code).toBe(false);
  }
});
