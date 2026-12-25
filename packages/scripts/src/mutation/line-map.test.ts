import { expect, test } from "bun:test";

import {
  type FaultOutcome,
  type LineStatus,
  lineStatuses,
  mergeModuleMaps,
  type ModuleMap,
  parseLcov,
} from "./line-map";

const moduleMap = (
  hits: ModuleMap["hits"],
  outcomes: readonly FaultOutcome[],
): ModuleMap => ({
  sha256: "a",
  hits,
  faults: outcomes.map((outcome, index) => ({
    start: index,
    end: index + 1,
    line: 1,
    original: "a",
    replacement: "b",
    outcome,
  })),
});

const STATUSES: readonly [
  hits: number,
  outcomes: FaultOutcome[],
  status: LineStatus,
][] = [
  [0, [], "never-run"],
  [2, [], "plain"],
  [2, ["noticed", "noticed"], "checked"],
  [2, ["noticed", "missed"], "unchecked"],
  [2, ["timeout", "missed"], "unchecked"],
  [2, ["noticed", "timeout"], "unknown"],
  [2, ["noticed", "broken"], "unknown"],
  [2, ["noticed", "not-tried"], "unknown"],
  [2, ["not-tried"], "unknown"],
];
test.each(STATUSES)(
  "a line that ran %d times with faults %j is %s",
  (hits, outcomes, status) => {
    expect(lineStatuses(moduleMap({ 1: hits }, outcomes)).get(1)).toBe(status);
  },
);

test("a module no test loads has never run", () => {
  expect([...lineStatuses(moduleMap({}, ["not-run"]))]).toEqual([
    [1, "never-run"],
  ]);
});

test("runs of different tests add up, and one that notices a fault settles it", () => {
  const merged = mergeModuleMaps(
    moduleMap({ 1: 1, 2: 0 }, ["missed", "timeout", "missed", "not-run"]),
    moduleMap({ 1: 1, 2: 3 }, ["noticed", "missed", "missed", "missed"]),
  );
  expect(merged.hits).toEqual({ 1: 2, 2: 3 });
  expect(merged.faults.map(({ outcome }) => outcome)).toEqual([
    "noticed",
    "timeout",
    "missed",
    "missed",
  ]);
});

test("runs over different sources are not joined", () => {
  expect(() =>
    mergeModuleMaps(moduleMap({}, []), { ...moduleMap({}, []), sha256: "b" }),
  ).toThrow("measure it again");
});

test("reads line counts per file from LCOV, and adds up two names of one file", () => {
  expect([
    ...parseLcov(
      "TN:\nSF:src/a.ts\nDA:1,2\nDA:3,0\nend_of_record\nSF:src/b.ts\nDA:1,1\nend_of_record\nSF:./src/a.ts\nDA:3,4\nend_of_record\n",
      (file) => file.replace("./", ""),
    ),
  ]).toEqual([
    [
      "src/a.ts",
      new Map([
        [1, 2],
        [3, 4],
      ]),
    ],
    ["src/b.ts", new Map([[1, 1]])],
  ]);
});
