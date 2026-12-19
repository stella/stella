export const BOE_HONORIFICS = [
  "D.",
  "D.ª",
  "Dña.",
  "Sr.",
  "Sra.",
  "Excmo.",
  "Excma.",
  "Ilmo.",
  "Ilma.",
] as const;

const BOE_SUBDIVISION_ABBREVIATIONS = [
  "ss.",
  "sig.",
  "sigs.",
  "apdo.",
  "apdos.",
  "apt.",
  "apart.",
  "párr.",
  "párrs.",
  "pár.",
  "parr.",
  "núm.",
  "núms.",
  "num.",
  "n.",
  "letr.",
  "inc.",
  "disp.",
  "disps.",
  "adic.",
  "trans.",
  "transit.",
  "fin.",
  "derog.",
  "secc.",
  "cap.",
  "tít.",
  "subapdo.",
] as const;

const BOE_ABBREVIATIONS = [
  ...BOE_HONORIFICS,
  ...BOE_SUBDIVISION_ABBREVIATIONS,
  "art.",
  "arts.",
  "etc.",
  "pág.",
  "págs.",
  "Ref.",
  "FJ.",
  "FFJJ.",
] as const;
const abbreviations = new Set(
  BOE_ABBREVIATIONS.map((word) => word.toLowerCase()),
);

// Keep punctuation in displayed headings but omit it from correction runs.
export function* boeSentences(source: string) {
  let start = 0;
  for (const match of source.matchAll(
    /(?<!\p{L})\p{L}+\.(?=\s|$)|\.(?=\s|$)(?!\s+[a-zñ]\))|[!?]|\n\n/gu,
  )) {
    const token = match[0];
    if (abbreviations.has(token.toLowerCase()) || /^\p{Lu}\.$/u.test(token)) {
      continue;
    }
    const end = match.index + token.length;
    const stop = token === "\n\n" ? match.index : end - 1;
    yield { text: source.slice(start, stop).trimEnd(), end };
    start = end;
  }
  if (start < source.length) {
    yield { text: source.slice(start).trimEnd(), end: source.length };
  }
}
