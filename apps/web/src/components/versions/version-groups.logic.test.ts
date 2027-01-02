import { expect, test } from "bun:test";

import { groupVersions } from "./version-groups.logic";

const shape = (labels: readonly (string | null)[], inSight: string[] = []) =>
  groupVersions({
    versions: labels.map((label, index) => ({ id: String(index), label })),
    staysInSight: ({ id }) => inSight.includes(id),
  }).map((group) =>
    group.type === "version"
      ? group.version.id
      : group.versions.map(({ id }) => id),
  );

test("work since the last named version stays in sight", () => {
  expect(shape([null, null, null, null, "Draft"])).toEqual([
    "0",
    "1",
    "2",
    "3",
    "4",
  ]);
  expect(shape([null, null, null, null])).toEqual(["0", "1", "2", "3"]);
});

test("older unnamed saves fold, a pair does not", () => {
  expect(shape(["Signed", null, null, null, "Draft", null, null])).toEqual([
    "0",
    ["1", "2", "3"],
    "4",
    "5",
    "6",
  ]);
});

test("the version in front of the reader never folds away", () => {
  expect(shape(["Signed", null, null, null, null, null], ["2"])).toEqual([
    "0",
    "1",
    "2",
    ["3", "4", "5"],
  ]);
});
