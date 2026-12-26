// After the bundle: prints what it reported as errors on the way and the
// roots it registered with the native side, as one line of JSON. Runs in the
// phone's engine: types only, no imports.

declare const bundleProblems: readonly string[];
declare const print: (line: string) => void;

const registry: unknown = Reflect.get(globalThis, "RN$AppRegistry");
const registered =
  typeof registry === "object" && registry !== null && "getAppKeys" in registry
    ? registry.getAppKeys
    : undefined;

print(
  JSON.stringify({
    problems: bundleProblems,
    registered: typeof registered === "function" ? registered() : [],
  }),
);
