import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";

/**
 * No test file leaves its fake `fetch`, `Response` or `Request` to the next
 * one. Unit test files share a process, so a fake a file does not take back
 * answers for every file after it, which then fails far from the cause. The
 * guard compares at each change of file and puts the real global back; the
 * end of the run fails with every file that left a fake.
 *
 * A fake a file installs while it loads is its own to use, so the first test
 * of a file records only what the last test of the file before it left. When
 * the later file installs its own fake while loading, that hides the earlier
 * one: this gap stays. Two files in a row that install the very same imported
 * fake while loading are not told apart.
 *
 * Nothing is compared while happy-dom is registered: it replaces these three
 * for as long as its document stands.
 *
 * The test preload installs the guard and owns the lifecycle hooks.
 */
const readNetworkGlobals = () =>
  new Map<string, unknown>([
    ["fetch", globalThis.fetch],
    ["Response", globalThis.Response],
    ["Request", globalThis.Request],
  ]);

const realGlobals = readNetworkGlobals();
const leftGlobals: { fake: unknown; report: string }[] = [];
let runningFile: string | undefined;
let atFirstTest = realGlobals;
let atLastTestEnd = realGlobals;

const closeFile = () => {
  if (runningFile === undefined || GlobalRegistrator.isRegistered) {
    return;
  }
  for (const [name, value] of readNetworkGlobals()) {
    const real = realGlobals.get(name);
    if (value === real || value !== atLastTestEnd.get(name)) {
      continue;
    }
    Object.assign(globalThis, { [name]: real });
    // A later file may have saved such a fake as the original while loading,
    // and puts it back: it is taken away again, but only the first is named.
    if (!leftGlobals.some(({ fake }) => fake === value)) {
      leftGlobals.push({
        fake: value,
        report:
          value === atFirstTest.get(name)
            ? `${name}, already there when ${runningFile} started: it set it while loading, or a file before it did`
            : `${name}, left by ${runningFile}`,
      });
    }
  }
};

/** Marks the file the test about to run belongs to, closing the one before. */
export const markNetworkGlobalsTestStarted = (file: string) => {
  if (file === runningFile) {
    return;
  }
  closeFile();
  runningFile = file;
  atFirstTest = readNetworkGlobals();
  atLastTestEnd = atFirstTest;
};

/** Notes the globals as the running test and its hooks left them. */
export const markNetworkGlobalsTestEnded = () => {
  atLastTestEnd = readNetworkGlobals();
};

/** Closes the last file of the run, which no later test does. */
export const markNetworkGlobalsRunEnded = closeFile;

/**
 * Hands over the fakes recorded so far and forgets them. Only the guard's own
 * regression test takes them: it leaves fakes on purpose and asserts on them.
 */
export const takeLeftNetworkGlobals = (): readonly string[] =>
  leftGlobals.splice(0).map(({ report }) => report);

/** Fails with every fake recorded since the last report, if any. */
export const reportLeftNetworkGlobals = () => {
  const left = takeLeftNetworkGlobals();
  if (left.length === 0) {
    return;
  }
  panic(
    `Fake network global(s) outlived their test file: restore them in an \`afterEach\` or \`afterAll\` outside every \`describe\`, so it covers all of the file's tests.\n${left.map((entry) => `  - ${entry}`).join("\n")}`,
  );
};
