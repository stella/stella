import { panic } from "better-result";

/**
 * Valkey's ACL glob match for the patterns the manifest uses: `*` matches any
 * run of characters (`:` and braces included) and every other character
 * matches itself. Valkey also reads `?`, `[...]` and `\` as glob syntax, so a
 * pattern containing one is refused here rather than matched as a literal.
 */
export const matchesValkeyGlob = (pattern: string, name: string): boolean => {
  if (/[?[\]\\]/u.test(pattern)) {
    return panic(`Unsupported glob syntax in ${pattern}`);
  }
  const [first = "", ...rest] = pattern.split("*");
  if (rest.length === 0) {
    return name === first;
  }
  const last = rest.at(-1) ?? "";
  if (
    !name.startsWith(first) ||
    !name.endsWith(last) ||
    name.length < first.length + last.length
  ) {
    return false;
  }
  let cursor = first.length;
  const end = name.length - last.length;
  for (const segment of rest.slice(0, -1)) {
    const found = name.indexOf(segment, cursor);
    if (found === -1 || found + segment.length > end) {
      return false;
    }
    cursor = found + segment.length;
  }
  return true;
};
