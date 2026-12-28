// After the bundle: loads every module it holds, as opening each page would,
// then prints what was reported as errors on the way and the roots registered
// with the native side, as one line of JSON. Runs in the phone's engine: types
// only, no imports.

declare const __r: (id: number) => unknown;
declare const bundleModuleIds: readonly number[];
declare const bundleProblems: string[];
declare const print: (line: string) => void;

const registry: unknown = Reflect.get(globalThis, "RN$AppRegistry");
const registered =
  typeof registry === "object" && registry !== null && "getAppKeys" in registry
    ? registry.getAppKeys
    : undefined;

// Some globals are set up when first read. No page loads their modules before
// that, and one loaded by its number first would find its own global half made.
for (const name of Object.getOwnPropertyNames(globalThis)) {
  Reflect.get(globalThis, name);
}

for (const id of bundleModuleIds) {
  try {
    __r(id);
  } catch (error) {
    bundleProblems.push(
      error instanceof Error
        ? `${error.message}\n${error.stack ?? ""}`
        : String(error),
    );
  }
}

print(
  JSON.stringify({
    modules: bundleModuleIds.length,
    problems: bundleProblems,
    registered: typeof registered === "function" ? registered() : [],
  }),
);
