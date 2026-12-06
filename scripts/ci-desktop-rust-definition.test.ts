import { expect, test } from "bun:test";

import { desktopRustDefinitionChanged } from "./ci-desktop-rust-definition";

const workflow = ({
  rustStep = "bun run env:check-crate-sources",
  otherStep = "bun run lint",
} = {}) =>
  [
    "jobs:",
    "  desktop-rust-tests:",
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
    "    steps:",
    `      - run: ${rustStep}`,
    "  ci-checks:",
    "    if: needs.ci-plan.outputs.package_checks_required == 'true'",
    "    steps:",
    `      - run: ${otherStep}`,
    "",
  ].join("\n");

const manifest = (scripts: Record<string, string>) =>
  JSON.stringify({ name: "fixture", scripts });

const BASE_SCRIPTS = {
  "env:check-crate-sources": "bun run env:readers",
  "env:readers": "bun --no-env-file scripts/env-dependency-readers.ts",
  lint: "oxlint",
};

type Revision = { workflow: string; manifest: string };

const changed = (base: Revision, head: Revision) =>
  desktopRustDefinitionChanged({
    base: "base",
    head: "head",
    read: (revision, file) => {
      const side = revision === "base" ? base : head;
      return file === "package.json" ? side.manifest : side.workflow;
    },
  });

const base = { workflow: workflow(), manifest: manifest(BASE_SCRIPTS) };

test("selects the desktop Rust jobs when a script they reach changes", () => {
  for (const name of ["env:check-crate-sources", "env:readers"] as const) {
    expect(
      changed(base, {
        ...base,
        manifest: manifest({
          ...BASE_SCRIPTS,
          [name]: `false && ${BASE_SCRIPTS[name]}`,
        }),
      }),
      name,
    ).toBe(true);
  }
});

test("selects the desktop Rust jobs when their workflow definition changes", () => {
  expect(
    changed(base, {
      ...base,
      workflow: workflow({ rustStep: "bun run env:readers" }),
    }),
  ).toBe(true);
});

test("ignores scripts and jobs the desktop Rust jobs do not run", () => {
  expect(
    changed(base, {
      workflow: workflow({ otherStep: "bun run lint --fix" }),
      manifest: manifest({ ...BASE_SCRIPTS, lint: "oxlint --deny-warnings" }),
    }),
  ).toBe(false);
});

test("fails without a base or a desktop Rust job to compare", () => {
  expect(() =>
    desktopRustDefinitionChanged({ base: "", head: "head", read: () => "" }),
  ).toThrow("no comparison base");
  expect(() =>
    changed(base, {
      ...base,
      workflow: "jobs:\n  ci-checks:\n    steps: []\n",
    }),
  ).toThrow("has no job gated on");
});
