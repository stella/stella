import { describe, expect, test } from "bun:test";

// mailauth parses inbound sender addresses with Nodemailer's address parser.
// The root `mailauth/nodemailer` resolution exists so that parser is the copy
// the API ships (apps/api/src/lib/email/inbound/README.md); a dependency
// update that moves only the API's Nodemailer would leave mailauth behind.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const resolvedVersion = (
  packages: Record<string, unknown>,
  key: string,
): string | undefined => {
  const entry = packages[key];
  if (entry === undefined) {
    return undefined;
  }
  const resolution = Array.isArray(entry) ? entry.at(0) : undefined;
  if (typeof resolution !== "string" || !resolution.startsWith("nodemailer@")) {
    throw new TypeError(`bun.lock package ${key} has no nodemailer resolution`);
  }
  return resolution.slice("nodemailer@".length);
};

describe("mailauth Nodemailer copy", () => {
  test("matches the Nodemailer version the API ships", async () => {
    const lock: unknown = Bun.JSONC.parse(
      await Bun.file(new URL("../bun.lock", import.meta.url)).text(),
    );
    if (!isRecord(lock) || !isRecord(lock["packages"])) {
      throw new TypeError("bun.lock must contain a packages map");
    }

    const shipped = resolvedVersion(lock["packages"], "nodemailer");
    expect(shipped).toBeDefined();
    // No scoped entry means mailauth resolves the shared top-level copy.
    const mailauthCopy =
      resolvedVersion(lock["packages"], "mailauth/nodemailer") ?? shipped;
    expect(mailauthCopy).toBe(shipped);
  });
});
