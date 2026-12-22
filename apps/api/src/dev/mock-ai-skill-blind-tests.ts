import type { ModelMessage } from "@tanstack/ai";
import * as v from "valibot";

import { SKILL_BLIND_TEST_LIMITS } from "@stll/api-contract/skill-blind-test";

import { sentencesOf, words } from "@/api/dev/mock-ai-list-verification";
import { SKILL_CONTENT_TOOL_NAME } from "@/api/lib/agent-skills/skill-content-tools";
import { answerSystemPrompt } from "@/api/lib/skill-blind-tests/prompts";

// The mock model's side of a blind test of a skill (apps/api/src/lib/
// skill-blind-tests/model.ts). Every answer comes from the request: the
// comparison keeps only quotes it finds in the texts, so canned ones would
// leave each verdict undecided. Two sentences say the same when they share
// most of their words, and differ when they share some.

const POINTS_MAX = 6;
const PLAIN_ANSWER_SENTENCES = 3;
const SAME_MIN = 0.6;
const RELATED_MIN = 0.25;
const SENTENCE_MIN_WORDS = 4;
const CITATION = /§|\b(?:Act|Section|Article|Code)\b/u;
const DATE = /\b\d{1,2}\.? \p{L}+ \d{4}\b|\b\d{4}-\d{2}-\d{2}\b/u;

const quotable = (text: string): string[] =>
  sentencesOf(text).filter(
    (sentence) =>
      sentence.length <= SKILL_BLIND_TEST_LIMITS.quoteChars &&
      words(sentence).size >= SENTENCE_MIN_WORDS,
  );

type Tagged = { name: string; text: string };

const taggedTexts = (request: string, tag: string): Tagged[] =>
  [
    ...request.matchAll(
      new RegExp(
        `<${tag}(?<name>[^>\\n]*)>\\n(?<text>[\\s\\S]*?)\\n</${tag}\\k<name>>`,
        "gu",
      ),
    ),
  ].map(({ groups }) => ({
    name: (groups?.["name"] ?? "").trim(),
    text: groups?.["text"] ?? "",
  }));

const textOf = (request: string, tag: string): string =>
  taggedTexts(request, tag)
    .map(({ text }) => text)
    .join("\n");

/** The part of the point's words the sentence shares. */
const shared = (point: string, sentence: string): number => {
  const asked = words(point);
  const said = words(sentence);
  return asked.size === 0
    ? 0
    : [...asked].filter((word) => said.has(word)).length / asked.size;
};

const closest = (point: string, sentences: readonly string[]) =>
  sentences
    .map((sentence) => ({ sentence, share: shared(point, sentence) }))
    .toSorted((left, right) => right.share - left.share)
    .at(0) ?? { sentence: "", share: 0 };

const pointsIn = (request: string) =>
  [
    ...textOf(request, "points").matchAll(
      /^\[(?<id>[^\]]+)\] \((?<kind>\w+)\) (?<text>.+)$/gmu,
    ),
  ].map(({ groups }) => ({
    id: groups?.["id"] ?? "",
    text: groups?.["text"] ?? "",
  }));

const listedKind = (sentence: string) => {
  if (CITATION.test(sentence)) {
    return "citation";
  }
  return DATE.test(sentence) ? "deadline" : "conclusion";
};

export const mockBlindTestPoints = (request: string) =>
  quotable(textOf(request, "outcome"))
    .slice(0, POINTS_MAX)
    .map((sentence) => ({
      kind: listedKind(sentence),
      text: sentence.slice(0, SKILL_BLIND_TEST_LIMITS.pointChars),
      quote: sentence,
    }));

export const mockBlindTestMatching = (request: string) => {
  const outcome = quotable(textOf(request, "outcome"));
  const answers = taggedTexts(request, "answer-").map(({ name, text }) => ({
    answer: name,
    sentences: quotable(text),
  }));
  return {
    points: pointsIn(request).map(({ id, text }) => ({
      id,
      answers: answers.map(({ answer, sentences }) => {
        const { sentence, share } = closest(text, sentences);
        return share < RELATED_MIN
          ? { answer, reading: "absent", outcomeQuote: null, answerQuote: null }
          : {
              answer,
              reading: share >= SAME_MIN ? "same" : "different",
              outcomeQuote: closest(text, outcome).sentence,
              answerQuote: sentence,
            };
      }),
    })),
    extras: answers.flatMap(({ answer, sentences }) =>
      sentences
        .filter((sentence) => closest(sentence, outcome).share < RELATED_MIN)
        .map((sentence) => ({ answer, text: sentence, quote: sentence })),
    ),
  };
};

export const mockBlindTestCauses = (request: string) => {
  const documents = taggedTexts(request, "document-")
    .map(({ text }) => text)
    .join("\n");
  const files = [
    ...request.matchAll(
      /<skill-file (?<path>[^>\n]+)>\n(?<text>[\s\S]*?)\n<\/skill-file \k<path>>/gu,
    ),
  ].map(({ groups }) => ({
    path: groups?.["path"] ?? "",
    sentences: quotable(groups?.["text"] ?? ""),
  }));
  return pointsIn(request).map(({ id, text }) => {
    const day = DATE.exec(text)?.[0];
    const source = files
      .map(({ path, sentences }) => ({ path, ...closest(text, sentences) }))
      .toSorted((left, right) => right.share - left.share)
      .at(0);
    return {
      id,
      skill:
        source === undefined || source.share < RELATED_MIN
          ? null
          : { path: source.path, quote: source.sentence },
      fact: {
        needed: day !== undefined,
        quote: day !== undefined && documents.includes(day) ? day : null,
      },
    };
  });
};

const loadedSkillSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({ resources: v.array(v.string()) }),
);

type BlindTestTurn =
  | { type: "tool"; name: string; input: Record<string, string> }
  | { type: "text"; text: string };

/**
 * The next turn of an answer: with the skill, its instructions, then its
 * first file, then the answer. Null when the request is no blind answer.
 */
export const mockBlindTestTurn = ({
  messages,
  request,
  system,
}: {
  messages: readonly ModelMessage[];
  request: string;
  system: string;
}): BlindTestTurn | null => {
  if (!system.includes(answerSystemPrompt(null))) {
    return null;
  }
  const facts = taggedTexts(request, "document-").flatMap(({ text }) =>
    quotable(text),
  );
  const answerOf = (sentences: readonly string[]): BlindTestTurn => ({
    type: "text",
    text: sentences
      .map((sentence, index) => `${String(index + 1)}. ${sentence}`)
      .join("\n"),
  });
  if (!system.includes(SKILL_CONTENT_TOOL_NAME.load)) {
    return answerOf(facts.slice(0, PLAIN_ANSWER_SENTENCES));
  }
  const results = messages.filter(({ role }) => role === "tool");
  if (results.length === 0) {
    return { type: "tool", name: SKILL_CONTENT_TOOL_NAME.load, input: {} };
  }
  const loaded = v.safeParse(loadedSkillSchema, results.at(0)?.content);
  const path = loaded.success ? loaded.output.resources.at(0) : undefined;
  return results.length === 1 && path !== undefined
    ? {
        type: "tool",
        name: SKILL_CONTENT_TOOL_NAME.readResource,
        input: { path },
      }
    : answerOf(facts);
};
