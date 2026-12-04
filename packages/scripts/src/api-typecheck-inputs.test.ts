import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  apiProgramTypecheckInputs,
  uncoveredApiTypecheckFiles,
} from "./api-typecheck-inputs";
import { apiTypecheckInputIssues } from "./api-typecheck-partition";

test("workspace covering inputs stay stable as files move and imports change within a root", async () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "api-covering-inputs-")),
  );
  const api = path.join(root, "apps/api");
  const project = path.join(api, "tsconfig.src.json");
  const source = path.join(api, "src/value.ts");
  const shared = path.join(root, "packages/shared/src/value.ts");
  try {
    mkdirSync(api, { recursive: true });
    writeFileSync(
      project,
      JSON.stringify({
        files: [],
        include: ["src/**/*.ts"],
        compilerOptions: { types: [] },
      }),
    );
    writeFileSync(
      path.join(api, "package.json"),
      JSON.stringify({
        scripts: { "typecheck:src": "bun check --project=tsconfig.src.json" },
      }),
    );
    const inputs = await apiProgramTypecheckInputs(project, [source, shared]);
    const added = [
      path.join(api, "src/new.test.ts"),
      path.join(api, "src/handlers/visual-sandbox/browser/value.ts"),
      path.join(api, "src/inventory.json"),
      path.join(root, "packages/shared/tests/new.test.ts"),
    ];
    expect(
      await apiProgramTypecheckInputs(project, [source, shared, ...added]),
    ).toEqual(inputs);
    expect(
      await apiProgramTypecheckInputs(project, [
        source,
        path.join(root, "packages/shared/moved.ts"),
      ]),
    ).toEqual(inputs);
    expect(
      uncoveredApiTypecheckFiles({
        files: [source, shared, ...added],
        inputs,
        project,
      }),
    ).toEqual([]);
    const other = path.join(root, "packages/other/src/value.ts");
    expect(
      uncoveredApiTypecheckFiles({ files: [other], inputs, project }),
    ).toEqual([other]);
    expect(
      await apiProgramTypecheckInputs(project, [source, shared, other]),
    ).toContain("$TURBO_ROOT$/packages/other/**");
    const programs = new Map([
      ["@stll/api#typecheck:src", [source, shared, ...added]],
    ]);
    const writeInputs = (values: string[]) =>
      writeFileSync(
        path.join(root, "turbo.json"),
        JSON.stringify({
          tasks: { "@stll/api#typecheck:src": { inputs: values } },
        }),
      );
    writeInputs(inputs);
    expect(await apiTypecheckInputIssues(root, programs)).toEqual([]);
    // An input the program does not load is reported with the command that
    // drops it, so a stale one cannot outlive the files it once covered.
    writeInputs([...inputs, "$TURBO_ROOT$/packages/retired/**"]);
    expect(await apiTypecheckInputIssues(root, programs)).toEqual([
      {
        path: "turbo.json",
        message:
          "@stll/api#typecheck:src cache inputs name what its program does not load ($TURBO_ROOT$/packages/retired/**); regenerate with `bun packages/scripts/src/api-typecheck-regenerate.ts`",
      },
    ]);
    for (const excluded of [
      "!src/**/*.test.ts",
      "!src/not-yet-created/**",
      "!src/handlers/visual-sandbox/browser/**",
      "!$TURBO_ROOT$/packages/shared/**",
      "!$TURBO_ROOT$/.npmrc",
    ]) {
      writeInputs([...inputs, excluded]);
      expect(
        (await apiTypecheckInputIssues(root, programs)).map(({ message }) =>
          message.split(";").at(0),
        ),
        excluded,
      ).toContain(
        `@stll/api#typecheck:src cache inputs name what its program does not load (${excluded})`,
      );
    }
    // A negation the program needs is as much a part of the inputs as a root.
    const negation = inputs.find((input) => input.startsWith("!"));
    if (negation === undefined) {
      throw new Error("The program's inputs exclude nothing");
    }
    writeInputs(inputs.filter((input) => input !== negation));
    expect(await apiTypecheckInputIssues(root, programs)).toEqual([
      {
        path: "turbo.json",
        message: `@stll/api#typecheck:src cache inputs leave out what its program loads (${negation}); regenerate with \`bun packages/scripts/src/api-typecheck-regenerate.ts\``,
      },
    ]);
    const repeatedInput = inputs.at(0) ?? "";
    writeInputs([...inputs, repeatedInput]);
    expect(await apiTypecheckInputIssues(root, programs)).toEqual([
      {
        path: "turbo.json",
        message: `@stll/api#typecheck:src cache inputs repeat ${repeatedInput}; regenerate with \`bun packages/scripts/src/api-typecheck-regenerate.ts\``,
      },
    ]);
    writeInputs(inputs.filter((input) => input !== "**"));
    // An empty program still needs its own sources' root, and no longer
    // loads the shared workspace the inputs name.
    expect(
      (
        await apiTypecheckInputIssues(
          root,
          new Map([["@stll/api#typecheck:src", []]]),
        )
      ).map(({ message }) => message.split(";").at(0)),
    ).toEqual([
      "@stll/api#typecheck:src cache inputs must cover the native resolved program and workspace discovery",
      "@stll/api#typecheck:src cache inputs leave out what its program loads (**)",
      "@stll/api#typecheck:src cache inputs name what its program does not load ($TURBO_ROOT$/packages/shared/**)",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
