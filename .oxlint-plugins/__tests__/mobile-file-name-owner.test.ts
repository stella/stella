import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: string) =>
  await lintSingleRule("mobile-file-name-owner", source, {
    cwd: "scratch",
    sourcePath: "apps/mobile/src/components/file-part-list.tsx",
  });

test.each([
  "export const A = ({ fileName }) => <Text>{fileName}</Text>;",
  "export const A = ({ file }) => <Text numberOfLines={2}>{file.fileName}</Text>;",
  "export const A = ({ file }) => <Text>{file?.fileName}</Text>;",
])("reports a bare file name: %s", async (source) => {
  expect(await lint(source)).toEqual([1]);
});

test.each([
  "export const A = ({ file }) => <FileName name={file.fileName} />;",
  "export const A = ({ fileName }) => <Text selectable>{fileName}</Text>;",
  "export const A = ({ name }) => <Text>{name}</Text>;",
])("accepts the owner, selectable names and other text: %s", async (source) => {
  expect(await lint(source)).toEqual([]);
});
