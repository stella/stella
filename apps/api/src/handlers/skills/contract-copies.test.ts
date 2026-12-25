import { describe, expect, test } from "bun:test";

import {
  SKILL_PACKAGE_FILE_EXTENSIONS,
  SKILL_RESOURCE_PATH_PATTERN,
} from "@stll/api-contract/agent-skills";
import { SKILL_PACKAGE_RESOURCE_PATH_PATTERN } from "@stll/skills/format";
import {
  SKILL_PACKAGE_FILE_TYPES,
  SKILL_PACKAGE_FORMATS,
} from "@stll/skills/package";

// The browser contract does not load the skills package, so it holds copies.
describe("the browser contract's copies of the skill package rules", () => {
  test("offer the file extensions the package format writes", () => {
    const written = SKILL_PACKAGE_FORMATS.map(
      (format) => `.${SKILL_PACKAGE_FILE_TYPES[format].extension}`,
    );
    expect(written).toEqual([...SKILL_PACKAGE_FILE_EXTENSIONS]);
  });

  test("accept the same resource paths", () => {
    expect(SKILL_RESOURCE_PATH_PATTERN).toEqual(
      SKILL_PACKAGE_RESOURCE_PATH_PATTERN,
    );
  });
});
