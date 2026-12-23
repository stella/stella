/**
 * Gives the current test's document its `fonts`, which every browser has and
 * the test DOM does not implement. No font ever loads there, so it is only a
 * target to listen on; a test that needs a loaded font fires `loadingdone`.
 */
export const provideDocumentFonts = (): void => {
  if (typeof document === "undefined" || "fonts" in document) {
    return;
  }
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: new EventTarget(),
  });
};
