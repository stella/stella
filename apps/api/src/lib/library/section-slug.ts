import { slugify } from "@stll/text-normalize";

type SectionTitle = {
  title: string;
  fallback: string;
  maxLength: number;
};

// Each key reserves a name, including names generated for earlier headings.
// Its cursor only advances. A numbered title can skip a suffix once across
// the whole book because a candidate has exactly one final numeric suffix.
export const claimSectionSlug = (
  nextSuffix: Map<string, number>,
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
