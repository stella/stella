import { expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import * as mdast from "mdast-util-from-markdown";

import { toChatDecisionPassageHref } from "@stll/api-contract";
import {
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";
import { resolveLegalCitationLinks } from "@stll/api-contract/legal-citation-links";
import { toSafeId } from "@stll/api-contract/safe-id";
import { assertProperty } from "@stll/property-testing";

import {
  analyzeChatAnswerMarkdown,
  chatAnswerCitationHrefs,
  chatAnswerDecisionTargets,
  chatAnswerMarkdownDocuments,
  citationUrlKey,
} from "@/components/chat/chat-decision-citations.logic";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import type { ExternalSourceReference } from "@/components/chat/external-source-store";
import { collectSourceChipEntries } from "@/components/chat/source-chips.logic";

import { indexSourceCitationMetadata } from "./chat-decision-citation-metadata.logic";

const APP_ORIGINS: ReadonlySet<string> = new Set(["https://app.test"]);

const firstId = "019a0000-0000-7000-8000-000000000101";
const secondId = "019a0000-0000-7000-8000-000000000103";
const origins = new Set(["https://app.example.test"]);
const publisherUrl = "https://publisher.example.test/decision/one";
const secondPublisherUrl = "https://publisher.example.test/decision/two";
const sources = [
  {
    title: "First decision",
    url: publisherUrl,
    caseLawDecision: { decisionId: firstId, caseNumber: "SYN 1/2026" },
  },
  {
    title: "Second decision",
    url: secondPublisherUrl,
    caseLawDecision: { decisionId: secondId, caseNumber: "SYN 2/2026" },
  },
] satisfies ExternalSourceReference[];
const decisionHref = (decisionId: string) =>
  toChatDecisionPassageHref({
    decisionId: toSafeId<"caseLawDecision">(decisionId),
    anchorId: "p-12",
    courtParagraphNumber: null,
  });
const targets = (markdown: string) =>
  chatAnswerDecisionTargets({
    hrefs: chatAnswerCitationHrefs(markdown),
    sources,
    appOrigins: origins,
  });

test("only rendered Markdown links identify decisions, excluding code images and unused definitions", () => {
  const cited = decisionHref(firstId);
  const uncited = decisionHref(secondId);
  const markdown = `[Applied reasons](${cited})\n\n[repeat][reasons]\n\n[reasons]: ${cited}\n[unused]: ${uncited}\n\n\`[code](${uncited})\`\n\n\`\`\`md\n[code block](${uncited})\n\`\`\`\n\n![image](${uncited})`;
  expect(chatAnswerCitationHrefs(markdown)).toEqual([cited, cited]);
  expect(targets(markdown)).toEqual([{ type: "id", decisionId: firstId }]);
});

test("publisher aliases and GFM links count only the cited decision rather than all returned hits", () => {
  expect(
    targets(`${publisherUrl}\n\n[Same decision](${decisionHref(firstId)})`),
  ).toEqual([{ type: "id", decisionId: firstId }]);
  expect(
    targets(`[First](${publisherUrl}) and [Second](${secondPublisherUrl}).`),
  ).toEqual([
    { type: "id", decisionId: firstId },
    { type: "id", decisionId: secondId },
  ]);
});

test("slug citations retain the canonical route target for hydration instead of inventing an ID", () => {
  const params = createCaseLawDecisionRouteParams({
    decisionId: firstId,
    caseNumber: "SYN 1/2026",
    country: "CZE",
    court: "Synthetic court",
    language: "cs",
    languageAlternates: [],
    slug: "synthetic-citation-decision",
  });
  const href = createCaseLawDecisionPath(params);
  expect(targets(`[Reasons](${href})`)).toEqual([{ type: "route", params }]);
  expect(
    targets(`[Foreign lookalike](https://foreign.example.test${href})`),
  ).toEqual([]);
});

test("only visible clarification analysis contributes Markdown and connector identity remains external", () => {
  const analysis = `[Reasons](${decisionHref(firstId)})`;
  const message = {
    id: "assistant-clarification",
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id: "ask",
        name: "ask-user",
        state: "input-complete",
        arguments: "{}",
        input: {
          analysis,
          questions: [
            {
              question: "Which governing law applies?",
              reason: "The answer changes the legal assessment.",
            },
          ],
        },
      },
    ],
  } satisfies ChatUIMessage;
  expect(analyzeChatAnswerMarkdown(message, true)).toEqual([
    decisionHref(firstId),
  ]);
  expect(analyzeChatAnswerMarkdown(message, false)).toEqual([]);
  expect(chatAnswerMarkdownDocuments(message, true)).toEqual([analysis]);
  expect(chatAnswerMarkdownDocuments(message, false)).toEqual([]);
  const external = {
    id: "assistant-external",
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id: "mcp-search",
        name: "mcp__external__search",
        state: "complete",
        arguments: "{}",
        output: {
          decisionId: firstId,
          caseNumber: "SYN 1/2026",
          url: publisherUrl,
          court: "Nejvyšší soud",
          country: "CZE",
          decisionDate: "2026-01-01",
        },
      },
    ],
  } satisfies ChatUIMessage;
  const extracted = collectSourceChipEntries({
    appOrigins: APP_ORIGINS,
    parts: external.parts,
  }).uniqueExternalSources;
  expect(extracted).toHaveLength(1);
  expect(extracted.at(0)?.caseLawDecision).toBeUndefined();
  expect(
    chatAnswerDecisionTargets({
      hrefs: [publisherUrl],
      sources: extracted,
      appOrigins: origins,
    }),
  ).toEqual([]);
  expect(chatAnswerMarkdownDocuments(external, true)).toEqual([]);
});

test("Markdown citation repetition and code wrapping preserve canonical identity ownership", async () => {
  await assertProperty(
    "Markdown citation repetition and code wrapping preserve canonical identity ownership",
    fc.property(fc.uuid(), fc.uuid(), (citedId, codeId) => {
      const citedHref = decisionHref(citedId);
      const codeHref = decisionHref(codeId);
      const markdown = `[Reasons](${citedHref}) and [again](${citedHref})\n\n\`[not a citation](${codeHref})\``;
      expect(targets(markdown)).toEqual([{ type: "id", decisionId: citedId }]);
    }),
  );
});

test("reference definitions stay scoped to the Markdown document that actually renders them", () => {
  const definition = `[reasons]: ${decisionHref(firstId)}`;
  const reference = "[Reasons][reasons]";
  expect(
    chatAnswerDecisionTargets({
      hrefs: analyzeChatAnswerMarkdown({
        parts: [
          { type: "text", content: reference },
          { type: "text", content: definition },
        ],
      }),
      sources,
      appOrigins: origins,
    }),
  ).toEqual([]);
  expect(
    chatAnswerDecisionTargets({
      hrefs: chatAnswerCitationHrefs(`${reference}\n\n${definition}`),
      sources,
      appOrigins: origins,
    }),
  ).toEqual([{ type: "id", decisionId: firstId }]);
});

test("the first reference definition wins in source order including nested blocks", () => {
  const first = decisionHref(firstId);
  const second = decisionHref(secondId);
  expect(
    targets(
      `> [reasons]: ${first}\n\n[reasons]: ${second}\n\n[Applied reasons][reasons]`,
    ),
  ).toEqual([{ type: "id", decisionId: firstId }]);
});

const reader = createCaseLawDecisionPath(
  createCaseLawDecisionRouteParams({
    decisionId: firstId,
    caseNumber: "SYN 1/2026",
    country: "CZE",
    court: "Synthetic court",
    language: "cs",
    languageAlternates: [],
    slug: "synthetic-citation-decision",
  }),
);
const aliases = [
  publisherUrl,
  `${publisherUrl}#p`,
  "/report",
  "https://app.example.test/report#part",
  "#local",
  "#other",
  decisionHref(firstId),
];
const citation = {
  court: "Synthetic court",
  courtShortCode: "SC",
  decisionDate: null,
};

test("URL and metadata indexes agree with ordered source searches", async () => {
  const alias = fc.constantFrom(...aliases);
  const source = fc.record({
    url: fc.oneof(alias, fc.constant(reader)),
    sourceUrl: fc.option(alias, { nil: undefined }),
    caseLawDecision: fc.option(
      fc.record({
        decisionId: fc.constantFrom(firstId, secondId),
        caseNumber: fc.constantFrom("25 Cdo 1", "30 Cdo 2", "III. ÚS 3"),
        citation: fc.option(fc.constant(citation), { nil: undefined }),
      }),
      { nil: undefined },
    ),
    title: fc.constant("Reasons"),
  });
  await assertProperty(
    "URL and metadata indexes agree with ordered source searches",
    fc.property(fc.array(source, { size: "small" }), (entries) => {
      for (const href of aliases) {
        const match = entries.find((entry) =>
          [entry.url, entry.sourceUrl].some(
            (url) =>
              url !== undefined &&
              citationUrlKey(url, origins) === citationUrlKey(href, origins),
          ),
        );
        const decisionId =
          href === decisionHref(firstId)
            ? firstId
            : match?.caseLawDecision?.decisionId;
        expect(
          chatAnswerDecisionTargets({
            hrefs: [href],
            sources: entries,
            appOrigins: origins,
          }),
        ).toEqual(decisionId === undefined ? [] : [{ type: "id", decisionId }]);
      }
      const metadata = indexSourceCitationMetadata(entries, origins);
      for (const id of [firstId, secondId]) {
        const complete = entries.find(
          (entry) =>
            entry.caseLawDecision?.decisionId === id &&
            entry.caseLawDecision.citation !== undefined &&
            resolveLegalCitationLinks({
              url: entry.url,
              sourceUrl: entry.sourceUrl ?? entry.url,
              appOrigins: origins,
            }).type === "decision",
        );
        const actual = metadata.get(id) ?? null;
        if (complete?.caseLawDecision === undefined) {
          expect(actual).toBeNull();
        } else {
          expect(actual).toEqual({
            ...citation,
            decisionId: id,
            caseNumber: complete.caseLawDecision.caseNumber,
            readerUrl: new URL(reader, "https://app.example.test").href,
            originalUrl:
              complete.sourceUrl === undefined ||
              complete.sourceUrl.startsWith("#")
                ? null
                : new URL(complete.sourceUrl, "https://app.example.test").href,
          });
        }
      }
    }),
  );
});

test("chips and decision targets parse each visible document once across streaming updates", () => {
  const parse = spyOn(mdast, "fromMarkdown");
  try {
    const secondPart = { type: "text" as const, content: secondPublisherUrl };
    const parts = [
      { type: "text" as const, content: publisherUrl },
      secondPart,
    ] satisfies ChatUIMessage["parts"];
    const analyze = () => {
      const { citations } = collectSourceChipEntries({
        parts,
        appOrigins: origins,
      });
      const hrefs = analyzeChatAnswerMarkdown({ parts }, true);
      expect(citations.hrefKeys).toEqual(new Set(hrefs));
      return chatAnswerDecisionTargets({ hrefs, sources, appOrigins: origins });
    };
    expect(analyze()).toHaveLength(2);
    expect(parse).toHaveBeenCalledTimes(2);
    secondPart.content = `\`${secondPublisherUrl}\``;
    expect(analyze()).toHaveLength(1);
    expect(parse).toHaveBeenCalledTimes(3);
  } finally {
    parse.mockRestore();
  }
});

for (const size of [10, 100]) {
  test(`resolving ${size} links and metadata inspects sources linearly`, () => {
    let inspections = 0;
    const entries = Array.from({ length: size }, (_, i) => ({
      title: "Reasons",
      get url() {
        inspections++;
        return reader;
      },
      sourceUrl: `${publisherUrl}/${String(i)}`,
      get caseLawDecision() {
        inspections++;
        return { decisionId: String(i), caseNumber: String(i), citation };
      },
    }));
    const hrefs = entries.map((entry) => entry.sourceUrl);
    expect(
      chatAnswerDecisionTargets({
        hrefs,
        sources: entries,
        appOrigins: origins,
      }),
    ).toHaveLength(size);
    expect(indexSourceCitationMetadata(entries, origins).size).toBe(size);
    expect(inspections).toBeLessThanOrEqual(6 * size);
  });
}
