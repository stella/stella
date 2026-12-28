/**
 * The test cases of a Bun JUnit report (`bun test --reporter=junit`), each
 * with the full name `bun test -t` matches against.
 *
 * Bun 1.4 writes one `<testsuite>` per file (its `name` is the file path), a
 * nested `<testsuite>` per `describe` block, and a `<testcase>` per test with
 * the path relative to the working directory in `file`. `--isolate` runs
 * still write every file into the one report; a file that registers no test
 * gets no `<testsuite>` at all. A skipped or todo test carries a `<skipped>`
 * child. The `classname` attribute joins the describe names innermost first
 * with ` > `, so it cannot be split back when a name contains ` > `; the
 * nesting of the `<testsuite>` elements is read instead.
 */

export type JunitTestCase = {
  /** The test file, relative to the directory the run started in, with `/`
   *  separators. */
  readonly file: string;
  /** The describe names outermost first, then the test name, joined by a
   *  space: the name a `-t` pattern is matched against. */
  readonly fullName: string;
  /** The test's own name, without its describe path. */
  readonly name: string;
  /** The describe names around the test, outermost first. */
  readonly scopes: readonly string[];
  /** The line that registered the test. */
  readonly line: number | undefined;
  /** How long it ran, in milliseconds. */
  readonly ms: number | undefined;
  readonly skipped: boolean;
  /** Why it failed: it ran out of time, or anything else. */
  readonly failure: "timeout" | "error" | undefined;
};

// XML names are case-sensitive: `&AMP;` is no entity, and stays as written.
const XML_ENTITY = /&(?:#[xX]([\da-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/gu;

const namedEntity = (name: string): string | undefined => {
  switch (name) {
    case "amp":
      return "&";
    case "apos":
      return "'";
    case "gt":
      return ">";
    case "lt":
      return "<";
    case "quot":
      return '"';
    default:
      return undefined;
  }
};

const MAX_CODE_POINT = 0x10_ff_ff;

const decodeXml = (text: string): string =>
  text.replaceAll(
    XML_ENTITY,
    (
      reference: string,
      hex: string | undefined,
      decimal: string | undefined,
      name: string | undefined,
    ) => {
      if (name !== undefined) {
        return namedEntity(name) ?? reference;
      }
      const codePoint =
        hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return codePoint <= MAX_CODE_POINT
        ? String.fromCodePoint(codePoint)
        : reference;
    },
  );

/** Report paths use the platform's separator; matrix paths use `/`. */
export const toPosixPath = (file: string): string => file.replaceAll("\\", "/");

const attribute = (attributes: string, name: string): string | undefined => {
  const value = new RegExp(`\\s${name}="([^"]*)"`, "u").exec(attributes)?.[1];
  return value === undefined ? undefined : decodeXml(value);
};

const numberAttribute = (
  attributes: string,
  name: string,
): number | undefined => {
  const value = Number(attribute(attributes, name) ?? Number.NaN);
  return Number.isFinite(value) ? value : undefined;
};

/**
 * Whether a failure is the test's own time limit. The message counts too: code
 * under test may throw an error named `TimeoutError`, which is a real answer.
 */
const ranOutOfTime = (attributes: string): boolean =>
  attribute(attributes, "type") === "TimeoutError" &&
  attribute(attributes, "message") === "test timed out";

// Bun escapes `<` and `>` inside attribute values and text, so every literal
// `<` starts a tag and every literal `>` ends one.
const TAG = /<(\/?)(testsuite|testcase|skipped|failure|error)\b([^>]*)>/gu;

export const parseJunitTestCases = (xml: string): JunitTestCase[] => {
  const cases: JunitTestCase[] = [];
  // The open <testsuite> names: the file first, then each describe block.
  const suites: string[] = [];
  let open: JunitTestCase | undefined;
  for (const [, closing = "", tag = "", rest = ""] of xml.matchAll(TAG)) {
    const selfClosing = rest.endsWith("/");
    if (tag === "testsuite") {
      if (closing === "/") {
        suites.pop();
      } else if (!selfClosing) {
        suites.push(attribute(rest, "name") ?? "");
      }
    } else if (tag === "testcase") {
      if (closing === "/") {
        if (open !== undefined) {
          cases.push(open);
        }
        open = undefined;
        continue;
      }
      const name = attribute(rest, "name") ?? "";
      const seconds = numberAttribute(rest, "time");
      const scopes = suites.slice(1);
      const testCase = {
        file: toPosixPath(attribute(rest, "file") ?? suites.at(0) ?? ""),
        fullName: [...scopes, name].join(" "),
        name,
        scopes,
        line: numberAttribute(rest, "line"),
        ms: seconds === undefined ? undefined : seconds * 1000,
        skipped: false,
        failure: undefined,
      };
      if (selfClosing) {
        cases.push(testCase);
      } else {
        open = testCase;
      }
    } else if (open !== undefined && closing === "") {
      if (tag === "skipped") {
        open = { ...open, skipped: true };
      } else if (!ranOutOfTime(rest)) {
        open = { ...open, failure: "error" };
      } else {
        // An error the test also reported says more than its time limit.
        open = { ...open, failure: open.failure ?? "timeout" };
      }
    }
  }
  return cases;
};
