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
])("accepts $name", async ({ source }) => {
  expect(await lint(`${OWNER}\n${TRANSPORT}\n${source}`)).toEqual([]);
});
