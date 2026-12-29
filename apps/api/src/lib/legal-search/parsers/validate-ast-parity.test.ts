import { expect, test } from "bun:test";

import { validateAst } from "@stll/case-law-parsers/validate-ast";
import { headMatterPrecedesBody } from "@stll/legal-ast/document-ast";

import {
  buildValidateAstFixtures,
  validateAstInputsOf,
} from "@/api/tests/helpers/validate-ast-inputs";

import verdicts from "./validate-ast-verdicts.golden.json";

const fixtures = await buildValidateAstFixtures();

const verdictsByFixture = Map.groupBy(verdicts, ({ name }) =>
  name.slice(0, name.lastIndexOf("#")),
);

test("every stored fixture has recorded verdicts, and none is left over", () => {
  expect(fixtures.length).toBeGreaterThan(0);
  expect(fixtures.map(({ name }) => name)).toEqual([
    ...verdictsByFixture.keys(),
  ]);
});

// A test per decision: replaying them all in one came close to its time limit.
test.each(fixtures)(
  "the verdicts on $name and its malformed variants stay exact",
  (fixture) => {
    const actual = validateAstInputsOf(fixture).map(
      ({ name, source, blocks }) => ({
        name,
        result: validateAst(source, blocks),
      }),
    );
    expect(JSON.stringify(actual)).toBe(
      JSON.stringify(verdictsByFixture.get(fixture.name)),
    );
  },
);

test("stored source fixtures keep head matter before the decision body", () => {
  for (const fixture of fixtures) {
    expect(headMatterPrecedesBody(fixture.parse().blocks), fixture.name).toBe(
      true,
    );
  }
});
