import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  lintSingleRule("checked-stored-payload-read", source, {
    sourcePath: "apps/api/src/handlers/case-law/example.ts",
  });

const OWNER = `import { checkedPayloadReader } from "@/api/lib/case-law/checked-payload-reader";`;
const TRANSPORT = `import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";`;

test.each([
  {
    name: "a direct call",
    source: `${TRANSPORT}
export const load = async (key: string) => await readStoredRawFromS3(key);`,
  },
  {
    name: "the reader an admission hands out",
    source: `declare const admit: <T>(read: (readers: { readStoredRawFromS3: (key: string) => T }) => T) => T;
export const load = (key: string) => admit(({ readStoredRawFromS3 }) => readStoredRawFromS3(key));`,
  },
  {
    name: "a member call",
    source: `declare const options: { readStoredRaw: (key: string) => unknown };
export const load = (key: string) => options.readStoredRaw(key);`,
  },
  {
    name: "a quoted member",
    source: `declare const options: { readStoredRaw: (key: string) => unknown };
export const load = (key: string) => options["readStoredRaw"](key);`,
  },
  {
    name: "an alias under another name",
    source: `${TRANSPORT}
export const load = readStoredRawFromS3;`,
  },
  {
    name: "a pattern that renames",
    source: `declare const options: { readStoredRaw: (key: string) => unknown };
export const { readStoredRaw: load } = options;`,
  },
  {
    name: "an import that renames",
    source: `
import { readStoredRawFromS3 as load } from "@/api/lib/legal-search/stored-raw";
export const use = load;`,
  },
  {
    name: "an option under another name",
    source: `${TRANSPORT}
export const io = { read: readStoredRawFromS3 };`,
  },
  {
    name: "the type of an option under another name",
    source: `type Readers = { readStoredRaw: (key: string) => unknown };
export type Io = { read: Readers["readStoredRaw"] };`,
  },
  {
    name: "a fallback between two readers",
    source: `declare const readStoredRaw: ((key: string) => unknown) | undefined; declare const other: (key: string) => unknown;
export const load = (key: string) => (readStoredRaw ?? other)(key);`,
  },
])("reports $name", async ({ source }) => {
  expect(await lint(source)).toEqual([2]);
});

test.each([
  {
    name: "a neighbour in a destructured object literal",
    source: `${TRANSPORT}
export const { readStoredRaw, load } = {
  readStoredRaw: readStoredRawFromS3,
  load: readStoredRawFromS3,
};`,
    line: 4,
  },
  {
    name: "a renamed neighbour in a destructuring",
    source: `declare const options: { readStoredRaw: (key: string) => unknown; readStoredRawFromS3: (key: string) => unknown };
export const { readStoredRaw, readStoredRawFromS3: load } = options;`,
    line: 2,
  },
  {
    name: "a default on an untracked neighbour in a destructuring",
    source: `${TRANSPORT}
declare const options: { readStoredRaw?: (key: string) => unknown; load?: (key: string) => unknown };
export const { readStoredRaw, load = readStoredRawFromS3 } = options;`,
    line: 3,
  },
  {
    name: "a nested destructured neighbour",
    source: `${TRANSPORT}
export const { nested: { readStoredRaw, load } } = {
  nested: {
    readStoredRaw: readStoredRawFromS3,
    load: readStoredRawFromS3,
  },
};`,
    line: 5,
  },
  {
    name: "a destructuring with an untracked neighbour on a call",
    source: `${TRANSPORT}
declare const makeReaders: (readStoredRaw: typeof readStoredRawFromS3) => { readStoredRaw: unknown; load: unknown };
export const { readStoredRaw, load } = makeReaders(readStoredRawFromS3);`,
    line: 3,
  },
  {
    name: "a parameter default destructuring with an untracked neighbour",
    source: `${TRANSPORT}
export const use = ({ readStoredRaw, load } = {
  readStoredRaw: readStoredRawFromS3,
  load: readStoredRawFromS3,
}) => ({ readStoredRaw, load });`,
    line: 4,
  },
  {
    name: "an assignment destructuring with an untracked neighbour",
    source: `${TRANSPORT}
let readStoredRaw: unknown;
let load: unknown;
({ readStoredRaw, load } = {
  readStoredRaw: readStoredRawFromS3,
  load: readStoredRawFromS3,
});
export const result = { readStoredRaw, load };`,
    line: 6,
  },
])("reports $name", async ({ source, line }) => {
  expect(await lint(source)).toEqual([line]);
});

test("reports a call through a checkedPayloadReader of another module", async () => {
  expect(
    await lint(`${TRANSPORT}
import { checkedPayloadReader } from "./mine";
export const read = checkedPayloadReader(readStoredRawFromS3);`),
  ).toEqual([3]);
});

test.each([
  {
    name: "the transport inside the checked reader",
    source: `export const load = async (key: string) => await checkedPayloadReader(readStoredRawFromS3).read(key);`,
  },
  {
    name: "a wrapper inside the checked reader",
    source: `export const { read } = checkedPayloadReader(async (key: string) => await readStoredRawFromS3(key, 10));`,
  },
  {
    name: "an option under a tracked name",
    source: `export const options = { readStoredRaw: readStoredRawFromS3 };`,
  },
  {
    name: "a function under a tracked name",
    source: `export const readOwnStoredRaw = async (key: string) => await readStoredRawFromS3(key);`,
  },
  {
    name: "a default of a tracked option",
    source: `export const use = ({ readStoredRaw = readStoredRawFromS3 }) => checkedPayloadReader(readStoredRaw);`,
  },
  {
    name: "the arguments of the transport",
    source: `export type Args = Parameters<typeof readStoredRawFromS3>;`,
  },
  {
    name: "a comparison",
    source: `export const given = (options: { readStoredRaw?: unknown }) => options.readStoredRaw === undefined;`,
  },
  {
    name: "a helper that takes bytes",
    source: `declare const readStoredRawListing: (raw: Uint8Array) => unknown;
export const listing = readStoredRawListing(new Uint8Array());`,
  },
  {
    name: "a destructuring whose matched target is tracked",
    source: `export const { a: readStoredRaw, other } = { a: readStoredRawFromS3, other: 1 };`,
  },
  {
    name: "a destructuring from options under a tracked name",
    source: `declare const options: { readStoredRaw: (key: string) => unknown };
export const { readStoredRaw } = options;`,
  },
])("accepts $name", async ({ source }) => {
  expect(await lint(`${OWNER}\n${TRANSPORT}\n${source}`)).toEqual([]);
});
