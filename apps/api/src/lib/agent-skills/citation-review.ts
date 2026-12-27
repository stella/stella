import {
  SKILL_BUILD_ENTRY_FILE,
  type SkillBuildCheck,
} from "@stll/api-contract/skill-build";
import { sha256Hex } from "@stll/sha256/bun";

/** Only offsets and hashes leave the private build. Readers reconstruct a
 * sentence from their own view of the skill, never from a saved quotation. */
export type CitationAnchor = {
  file: string;
  sentence: string;
  start: number;
  length: number;
  revision: number;
  checkedAt: string | null;
};
export type CitationReview = {
  reviewerId: string;
  basis: string;
  stella: number;
  unresolved: number;
  anchors: CitationAnchor[];
};
type SkillReviewFile = { path: string; content: string };

const segmenter = new Intl.Segmenter("und", { granularity: "sentence" });
const fileKey = (path: string) => sha256Hex(path);
const sentencesIn = (content: string) => {
  const sentences = new Map<string, { text: string; offset: number } | null>();
  for (const { segment, index } of segmenter.segment(content)) {
    const text = segment.trim();
    if (!text) {
      continue;
    }
    const digest = sha256Hex(text);
    sentences.set(
      digest,
      sentences.has(digest)
        ? null
        : { text, offset: index + segment.indexOf(text) },
    );
  }
  return sentences;
};

// A clause number may continue beyond punctuation (8.2.1, 8.2(a)).
const completeCitation = (text: string, start: number, length: number) => {
  const before = text.slice(0, start);
  const after = text.slice(start + length);
  return (
    !/[\p{L}\p{M}\p{N}_][./(–-]?$/u.test(before) &&
    !/^(?:[\p{L}\p{M}\p{N}_]|[./(–-][\p{L}\p{N}])/u.test(after)
  );
};

// Inconsistent records stay open until someone reviews the actual text.
const distinctChecks = (checks: readonly SkillBuildCheck[]) => {
  const distinct = new Map<string, SkillBuildCheck>();
  for (const check of checks) {
    const key = JSON.stringify([check.path, check.citation]);
    if (!distinct.has(key) || check.state === "unverified") {
      distinct.set(key, check);
    }
  }
  return distinct.values();
};

type Sentences = ReturnType<typeof sentencesIn>;
const locate = (sentences: Sentences, citation: string) => {
  let match: { sentence: string; start: number } | null = null;
  for (const [sentence, item] of sentences) {
    if (!item) {
      continue;
    }
    const start = item.text.indexOf(citation);
    if (start === -1) {
      continue;
    }
    if (match || !completeCitation(item.text, start, citation.length)) {
      return null;
    }
    match = { sentence, start };
  }
  return match;
};

/** A file or folder in a proposal need not exist in a saved skill. Leave
 * unmatched or ambiguous checks open without revealing their original text. */
export const anchorCitations = (
  checks: readonly SkillBuildCheck[],
  files: readonly SkillReviewFile[],
  basis: string,
  reviewerId: string,
): CitationReview => {
  const available = new Map(files.map((file) => [file.path, file.content]));
  const indexed = new Map<string, Sentences>();
  const anchors: CitationAnchor[] = [];
  let stella = 0;
  let unresolved = 0;
  for (const check of distinctChecks(checks)) {
    if (check.state !== "unverified") {
      stella++;
      continue;
    }
    const { path, citation } = check;
    const text = available.get(path);
    if (
      !text ||
      !citation ||
      text.indexOf(citation) !== text.lastIndexOf(citation)
    ) {
      unresolved++;
      continue;
    }
    const sentences = indexed.get(path) ?? sentencesIn(text);
    indexed.set(path, sentences);
    const found = locate(sentences, citation);
    if (!found) {
      unresolved++;
      continue;
    }
    anchors.push({
      file: fileKey(path),
      ...found,
      revision: 0,
      length: citation.length,
      checkedAt: null,
    });
  }
  return { reviewerId, basis, stella, unresolved, anchors };
};

export const citationRows = (
  review: CitationReview,
  files: readonly SkillReviewFile[],
) => {
  const available = new Map(files.map((file) => [fileKey(file.path), file]));
  const indexed = new Map<string, Sentences>();
  return review.anchors.flatMap((anchor, index) => {
    const file = available.get(anchor.file);
    if (!file) {
      return [];
    }
    const sentences = indexed.get(anchor.file) ?? sentencesIn(file.content);
    indexed.set(anchor.file, sentences);
    const sentence = sentences.get(anchor.sentence);
    if (!sentence) {
      return [];
    }
    const { start, length, checkedAt } = anchor;
    const citation = sentence.text.slice(start, start + length);
    const offset = sentence.offset + start;
    const prefix = file.content.slice(0, offset);
    const passage =
      file.path === SKILL_BUILD_ENTRY_FILE
        ? `L${String(1 + (prefix.match(/\n/gu)?.length ?? 0))}:${String(offset - prefix.lastIndexOf("\n"))}`
        : null;
    const auditKey = sha256Hex(
      JSON.stringify([
        review.basis,
        anchor.file,
        anchor.sentence,
        start,
        length,
      ]),
    );
    const key = sha256Hex(
      JSON.stringify([auditKey, anchor.revision, checkedAt]),
    );
    return [
      {
        key,
        auditKey,
        index,
        path: file.path,
        sentence: sentence.text,
        offset: sentence.offset,
        citation,
        checkedAt,
        passage,
      },
    ];
  });
};

export const reviewBasis = (id: string, date: Date, hash: string | null) =>
  sha256Hex(JSON.stringify([id, date, hash]));

// A new automated pass may change the set of open items without changing
// what a person checked. Match on the file, sentence and exact citation.
export const reconcileCitations = (
  previous: CitationReview,
  next: CitationReview,
  current: boolean,
): CitationReview => {
  const identity = (a: CitationAnchor) =>
    JSON.stringify([a.file, a.sentence, a.start, a.length]);
  const prior = new Map(previous.anchors.map((a) => [identity(a), a]));
  const anchors = next.anchors.flatMap((anchor) => {
    const matching = prior.get(identity(anchor));
    if (matching) {
      return [matching];
    }
    return current ? [anchor] : [];
  });
  return {
    ...next,
    unresolved: next.unresolved + next.anchors.length - anchors.length,
    anchors,
  };
};
