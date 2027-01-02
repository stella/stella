/// <reference lib="webworker" />

/**
 * Runs one of the PDF workers as a browser without explicit resource
 * management does. The engine's classes carry a dispose method only where the
 * browser has the symbol when they load, so it goes before they do.
 */
const present = Symbol;
const isMissing = (key: string | symbol) =>
  key === "dispose" || key === "asyncDispose";
Object.defineProperty(globalThis, "Symbol", {
  configurable: true,
  value: new Proxy(() => undefined, {
    apply: (_target, _self, [description]: [string | undefined]) =>
      present(description),
    get: (_target, key): unknown =>
      isMissing(key) ? undefined : Reflect.get(present, key),
    has: (_target, key) => !isMissing(key) && key in present,
  }),
});
// The search workers refuse to run outside a browser's dedicated worker.
for (const name of ["importScripts", "WorkerGlobalScope"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: () => undefined,
  });
}

/** What the fixture itself tells the test, beside the worker's answers. */
export type PdfWorkerSignal =
  | { signal: "loaded" }
  | { signal: "reported"; name: string; everything: string };
const signal = (message: PdfWorkerSignal) =>
  globalThis.postMessage(message, []);

/** Every field an error carries, also the ones that are not enumerable. */
const everythingIn = (error: unknown) =>
  error instanceof Error
    ? [
        String(error),
        ...Object.getOwnPropertyNames(error).map(
          (key) =>
            `${key}: ${Bun.inspect(Reflect.get(error, key), { depth: 8 })}`,
        ),
      ].join("\n")
    : String(error);

// Bun ends a worker that reports an error; a browser lets it go on.
Object.defineProperty(globalThis, "reportError", {
  configurable: true,
  value: (error: unknown) => {
    signal({
      signal: "reported",
      name: error instanceof Error ? error.name : typeof error,
      everything: everythingIn(error),
    });
  },
});

// Vite turns these imports into asset URLs.
Bun.plugin({
  name: "vite-asset-url",
  setup(build) {
    build.onLoad({ filter: /\?url$/u }, ({ path }) => ({
      contents: `export default ${JSON.stringify(Bun.pathToFileURL(path.replace(/\?url$/u, "")).href)};`,
      loader: "js",
    }));
  },
});

/** The editor's worker, reading spoiled JSON from the engine. */
const contentWithSpans = async (spoil: (spans: string) => string) => {
  const { parse } = JSON;
  JSON.parse = (text: string): unknown => parse(spoil(text));
  return await import("./pdf-content-worker");
};

const WORKERS = {
  content: async () => await import("./pdf-content-worker"),
  /** The page's text stands where JSON should begin. */
  contentTextNotJson: async () =>
    await contentWithSpans((spans) => spans.replace(/^.*?"text":"/u, "")),
  /** The page's text stands where its place should be. */
  contentTextAsBounds: async () =>
    await contentWithSpans((spans) =>
      spans.replace(
        /"bounds":\[[^\]]*\],"text":("[^"]*")/u,
        '"bounds":$1,"text":$1',
      ),
    ),
  pageText: async () => await import("./pdf-page-text-worker"),
  search: async () => await import("./pdf-search-worker"),
  viewer: async () => await import("./pdf-viewer-worker"),
} as const;
export type PdfWorkerName = keyof typeof WORKERS;

// The first message names the worker; the worker answers the ones after it.
globalThis.addEventListener(
  "message",
  ({ data }: MessageEvent<PdfWorkerName>) => {
    WORKERS[data]()
      .then(() => signal({ signal: "loaded" }))
      .catch((error: unknown) => globalThis.reportError(error));
  },
  { once: true },
);
