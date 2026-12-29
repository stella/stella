import { clampSearchQueryParam } from "./limits";

/**
 * The longest search over a person's memories, in characters. The memories
 * list refuses a longer one and the search box stops typing there.
 */
export const MEMORY_SEARCH_MAX_CHARS = 200;

/**
 * A memory search as the list takes it: trimmed, then cut to
 * `MEMORY_SEARCH_MAX_CHARS` UTF-16 units and the URL parameter's byte bound,
 * never splitting a character. Empty when nothing is left to search for.
 */
export const clampMemorySearch = (text: string): string => {
  const clamped = clampSearchQueryParam(text.trim());
  let units = 0;
  for (const character of clamped) {
    if (units + character.length > MEMORY_SEARCH_MAX_CHARS) {
      break;
    }
    units += character.length;
  }
  return clamped.slice(0, units).trim();
};

/** Maximum length of a manually entered memory across all scopes. */
export const MEMORY_CONTENT_MAX_CHARS = 4000;
