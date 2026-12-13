/** The script that runs a workspace's property tests, preload included. */
export const PROPERTY_SCRIPT = "test:property";

export const PROPERTY_PRELOAD = "@stll/property-testing/preload";

// This package tests the property runner itself, so its properties stay in
// its ordinary suite and it has no property script.
const PROPERTY_TESTING_WORKSPACE = "packages/property-testing";

const WORKSPACE_FILE = /^((?:apps|packages)\/[^/]+)\/(.+)$/u;

/** What runs the properties of a test file, and the file as that runner names it. */
export type PropertyRunner =
  /** Root tooling (`scripts/`, lint plugins): `bun test` at the repository root. */
  | { type: "root"; testFile: string }
  /** The workspace's `test:property` script. */
  | { type: "property-script"; workspace: string; testFile: string }
  /** The workspace's ordinary `test` script. */
  | { type: "test-script"; workspace: string; testFile: string };

/**
 * The runner that owns a repo-relative test file. The convention guard holds
 * every workspace it names to having that script, and failure reports build
 * their replay command from it.
 */
export const propertyRunnerOf = (file: string): PropertyRunner => {
  const [, workspace, workspaceFile] = WORKSPACE_FILE.exec(file) ?? [];
  if (workspace === undefined || workspaceFile === undefined) {
    return { testFile: `./${file}`, type: "root" };
  }
  return {
    testFile: `./${workspaceFile}`,
    type:
      workspace === PROPERTY_TESTING_WORKSPACE
        ? "test-script"
        : "property-script",
    workspace,
  };
};
