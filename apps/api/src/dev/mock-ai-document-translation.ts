// The mock model's answer to a document translation
// (apps/api/src/lib/document-translation/ai.ts). It answers from the request:
// the caller matches segments by id and refuses a text whose formatting
// markers changed, so a fixed answer would translate nothing.

const SEGMENTS = "Segments to translate:\n";
const TARGET =
  /^(?:Source language: .+?\. )?Target language: (?<target>[^.]+)\./u;
const OPENING_MARKER = /\[\[stella-translation:[^\]]+\]\]/gu;

/** Long enough for a person to leave the page while the job still runs. */
const TRANSLATION_DELAY_MS = 3000;

/** Each text with its language in front, such as `[DE] The rent is due.` */
export const mockTranslatedSegments = (request: string) => {
  const target = TARGET.exec(request)?.groups?.["target"];
  const start = request.lastIndexOf(SEGMENTS);
  if (target === undefined || start === -1) {
    return null;
  }
  return request
    .slice(start + SEGMENTS.length)
    .split("\n")
    .flatMap((line) => {
      const separator = line.indexOf(": ");
      return separator === -1
        ? []
        : [
            {
              id: line.slice(0, separator),
              text: line
                .slice(separator + 2)
                .replaceAll(
                  OPENING_MARKER,
                  (marker) => `${marker}[${target}] `,
                ),
            },
          ];
    });
};

export const answerMockTranslation = async (request: string) => {
  const items = mockTranslatedSegments(request);
  if (items === null) {
    return null;
  }
  await Bun.sleep(TRANSLATION_DELAY_MS);
  return { items };
};
