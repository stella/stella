import { slugify } from "@stll/text-normalize";

type SectionTitle = {
  title: string;
  fallback: string;
  maxLength: number;
};

// A claim may probe individual keys. Exposing iteration here would let a
// full scan escape the per-book operation count.
type SuffixIndex = Pick<Map<string, number>, "get" | "has"> & {
  set: (key: string, value: number) => void;
};

// Each key reserves a name, including names generated for earlier headings.
// Its cursor only advances. A numbered title can skip a suffix once across
// the whole book because a candidate has exactly one final numeric suffix.
export const claimSectionSlug = (
  nextSuffix: SuffixIndex,
  { title, fallback, maxLength }: SectionTitle,
): string => {
  const base = slugify(title, {
    charset: "ascii",
    separator: "-",
    fallback,
    maxLength,
  });
  let suffix = nextSuffix.get(base);
  if (suffix === undefined) {
    nextSuffix.set(base, 2);
    return base;
  }
  let candidate = `${base}-${String(suffix)}`;
  while (nextSuffix.has(candidate)) {
    suffix += 1;
    candidate = `${base}-${String(suffix)}`;
  }
  nextSuffix.set(base, suffix + 1);
  nextSuffix.set(candidate, 2);
  return candidate;
};
