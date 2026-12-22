// Vite inlines these small PDF fixtures as base64 data URLs.
export const pdfFixtureBytes = (url: string): ArrayBuffer => {
  const binary = atob(url.slice(url.indexOf(",") + 1));
  return Uint8Array.from(binary, (character) => character.codePointAt(0) ?? 0)
    .buffer;
};
