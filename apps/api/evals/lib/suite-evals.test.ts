import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import * as v from "valibot";

import {
  SUITE_EVAL_IDS,
  SUITE_EVAL_TYPE,
  SUITE_EVALS,
  suiteEvalCommand,
} from "./suite-evals";

const EVALS_DIR = nodePath.join(import.meta.dir, "..");

const evalSources = new Map(
  readdirSync(EVALS_DIR)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => [
      name,
      readFileSync(nodePath.join(EVALS_DIR, name), "utf-8"),
    ]),
);

const filesWhere = (matches: (source: string) => boolean): string[] =>
  [...evalSources]
    .filter(([, source]) => matches(source))
    .map(([name]) => name)
    .toSorted();

describe("the list of suite evals", () => {
  test("names every eval file that calls the harness, and no other", () => {
    const listed: string[] = SUITE_EVAL_IDS.map(
      (id) => SUITE_EVALS[id].file,
    ).toSorted();

    expect(listed.length).toBeGreaterThan(0);
    expect(listed).toEqual(
      filesWhere((source) => source.includes("runEvalCli(")),
    );
  });

  test("marks as judged exactly the evals that declare the judge", () => {
    const judged: string[] = SUITE_EVAL_IDS.filter(
      (id) => SUITE_EVALS[id].type === SUITE_EVAL_TYPE.judged,
    )
      .map((id) => SUITE_EVALS[id].file)
      .toSorted();

    expect(judged.length).toBeGreaterThan(0);
    expect(judged).toEqual(
      filesWhere((source) => source.includes("judge: EVAL_JUDGE")),
    );
  });

  test("starts each eval the way its own package script does", () => {
    const { scripts } = v.parse(
      v.object({ scripts: v.record(v.string(), v.string()) }),
      JSON.parse(
        readFileSync(nodePath.join(EVALS_DIR, "..", "package.json"), "utf-8"),
      ),
    );
    const env = "NODE_ENV=development STELLA_LOCAL_DEV=1";

    expect(scripts["eval:suite"]).toBe(
      `${env} ${suiteEvalCommand("suite.ts").join(" ")}`,
    );
    for (const id of SUITE_EVAL_IDS) {
      const { file, before } = SUITE_EVALS[id];
      expect(scripts[`eval:${id}`]).toBe(
        [
          ...before.map((command) => command.join(" ")),
          `${env} ${suiteEvalCommand(file).join(" ")}`,
        ].join(" && "),
      );
    }
  });
});
