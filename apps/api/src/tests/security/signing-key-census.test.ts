import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// Only the API holds the deployment auth secret, so the census covers its
// package: sources, scripts and tests alike.
const apiRoot = path.resolve(import.meta.dir, "../../..");

/** The one module that reads the secret; it derives a key per purpose. */
const SECRET_OWNER = "src/lib/auth/signing-keys.ts";

// A member or index read on any environment object, but not an assignment
// to it (a test setup seeding the variable is not a read).
const SECRET_MEMBER_READ =
  /\benv\s*(?:\.\s*BETTER_AUTH_SECRET\b|\[\s*["'`]BETTER_AUTH_SECRET["'`]\s*\])(?!\s*(?:\?\?|\|\||&&)?=(?!=))/u;
const SECRET_DESTRUCTURE =
  /\{[^{}]*\bBETTER_AUTH_SECRET\b[^{}]*\}\s*=\s*(?:(?:process|Bun|import\.meta)\.)?env\b/u;

// This file spells reads out as examples for the matcher below.
const sourceFiles = () =>
  [
    ...new Glob("{src,scripts}/**/*.{ts,tsx,mts}").scanSync({
      cwd: apiRoot,
    }),
  ].filter(
    (file) =>
      !file.includes("/node_modules/") &&
      path.join(apiRoot, file) !== import.meta.path,
  );

const readsSecret = (source: string) =>
  SECRET_MEMBER_READ.test(source) || SECRET_DESTRUCTURE.test(source);

describe("signing key census", () => {
  test("only the signing-key owner reads the auth secret", () => {
    const readers = sourceFiles().filter((file) =>
      readsSecret(readFileSync(path.join(apiRoot, file), "utf-8")),
    );

    expect(readers).toEqual([SECRET_OWNER]);
  });

  test("recognises every spelling of a read and ignores a setup write", () => {
    for (const read of [
      "sign(env.BETTER_AUTH_SECRET)",
      'sign(env["BETTER_AUTH_SECRET"])',
      "sign(process.env.BETTER_AUTH_SECRET)",
      "sign(Bun.env['BETTER_AUTH_SECRET'])",
      "const same = env.BETTER_AUTH_SECRET === other;",
      "const { BETTER_AUTH_SECRET } = env;",
      "const { BETTER_AUTH_SECRET: secret } = process.env;",
    ]) {
      expect({ read, matched: readsSecret(read) }).toEqual({
        read,
        matched: true,
      });
    }
    for (const write of [
      'process.env["BETTER_AUTH_SECRET"] ??= "x".repeat(32);',
      'process.env.BETTER_AUTH_SECRET = "x".repeat(32);',
      'testState.setConfig("BETTER_AUTH_SECRET", "y".repeat(32));',
      'const example = { BETTER_AUTH_SECRET: "x".repeat(32) };',
    ]) {
      expect({ write, matched: readsSecret(write) }).toEqual({
        write,
        matched: false,
      });
    }
  });
});
