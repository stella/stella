export const hasDecodedMarkup = (text: string) =>
  /<\/?(?:partyblock|br|div|span|table|tr|td|input|form|font|script|style|iframe|img|pre|html|body|hr)(?:\s+[\w:-]+\s*=[^<>]*|\s*\/?)>|<\/(?:a|p|b|i|em|sup|strong)>|<a\s+href\s*=|&(?:amp|nbsp|lt|gt|quot);/iu.test(
    text,
  );

type TextEvidence = {
  readonly unresolvedOverlap: boolean;
  readonly unknownRole: boolean;
  readonly decodedMarkup: boolean;
};

export const checkText = (evidence: TextEvidence) => {
  const reason = (() => {
    if (evidence.unknownRole) {
      return "unknown-role" as const;
    }
    if (evidence.decodedMarkup) {
      return "decoded-markup" as const;
    }
    if (evidence.unresolvedOverlap) {
      return "unresolved-overlap" as const;
    }
    return null;
  })();
  if (reason === null) {
    return { status: "accepted" } as const;
  }
  return {
    status: "held",
    reason,
  } as const;
};

type Passage = {
  readonly source: "apparatus" | "quote" | "body";
  readonly text: string;
};

// A document can repeat a publisher summary or a body even within a
// single rendering. This is a review signal only, never a deletion rule.
export const hasUnresolvedRepetition = (passages: readonly Passage[]) => {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const apparatus = new Set<string>();
  let total = 0;
  let copies = 0;
  for (const { text, source } of passages) {
    for (const paragraph of text.split("\n\n")) {
      if (paragraph.length <= 200) {
        continue;
      }
      const key = paragraph
        .replace(/[^\p{L}\p{N}_]+/gu, " ")
        .trim()
        .toLowerCase();
      if (
        key.length <= 200 ||
        (key.length <= 400 && Array.from(key).length <= 200)
      ) {
        continue;
      }
      total++;
      if (source === "quote") {
        continue;
      }
      if (source === "apparatus") {
        apparatus.add(key);
      }
      if (seen.has(key)) {
        repeated.add(key);
        copies++;
      }
      seen.add(key);
    }
  }
  if (total < 4 || copies * 10 < total * 3) {
    return false;
  }
  // A repeated formula or a brief order reproduced in its minutes
  // supplies less evidence than a repeated series of findings.
  return (
    repeated.size >= 3 ||
    [...repeated].filter((key) => apparatus.has(key)).length >= 2
  );
};
