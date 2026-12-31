/**
 * Name tokens that only a signature (or a certification pointing at one) puts
 * into a file. `/ByteRange` sits in every signature dictionary, including
 * document timestamps, and those dictionaries are never compressed into object
 * streams: their /Contents must be left out of the signed bytes in place.
 */
const SIGNATURE_NAMES = new Set(["ByteRange", "DocMDP"]);

// A PDF name token: a slash, then regular characters or #xx escapes.
const ESCAPED_NAME =
  /\/((?:[^\s/<>[\]()%{}#]|#[\da-f]{2})*#[\da-f]{2}(?:[^\s/<>[\]()%{}#]|#[\da-f]{2})*)/giu;

const decodeName = (name: string) =>
  name.replaceAll(/#([\da-f]{2})/giu, (_, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );

/**
 * Whether the raw file carries a signature in any revision. A later revision
 * can remove the field, move its /V onto an inherited parent, or drop SigFlags,
 * none of which unsigns the earlier bytes, so this reads the source itself
 * rather than the current form. A stray match only keeps a file unchanged.
 */
export const rawBytesCarrySignature = (source: Uint8Array): boolean => {
  const text = new TextDecoder("latin1").decode(source);
  for (const name of SIGNATURE_NAMES) {
    if (text.includes(`/${name}`)) {
      return true;
    }
  }
  for (const match of text.matchAll(ESCAPED_NAME)) {
    if (SIGNATURE_NAMES.has(decodeName(match[1] ?? ""))) {
      return true;
    }
  }
  return false;
};
