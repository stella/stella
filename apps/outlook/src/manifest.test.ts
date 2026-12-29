import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  renderManifest,
  resolveManifestPlaceholders,
  resolveOutlookRuntimeConfig,
} from "../scripts/render-manifest";
import {
  ManifestValidationError,
  validateManifestFile,
} from "../scripts/validate-manifest";
import {
  OUTLOOK_FEATURE_REQUIREMENTS,
  OUTLOOK_MAILBOX_FLOOR,
} from "./lib/office-requirements";

/** Why the manifest is refused, or `null` for a valid one. */
const manifestRefusal = async (xml: string): Promise<unknown> => {
  const dir = mkdtempSync(path.join(tmpdir(), "stella-manifest-"));
  const manifestPath = path.join(dir, "manifest.xml");
  writeFileSync(manifestPath, xml);
  try {
    return await validateManifestFile(manifestPath).then(
      () => null,
      (error: unknown) => error,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
};

describe("manifest XSD validation", () => {
  test("keeps the checked-in sideload manifest bound to the dev template", () => {
    const checkedInManifest = readFileSync(
      path.resolve(import.meta.dirname, "..", "manifest.xml"),
      "utf-8",
    );

    expect(checkedInManifest).toBe(renderManifest("dev", {}));
  });

  test("the rendered dev and prod manifests are schema-valid", async () => {
    expect(await manifestRefusal(renderManifest("dev"))).toBeNull();
    expect(await manifestRefusal(renderManifest("prod"))).toBeNull();
  });

  test("rejects a Taskpane-only GetStarted under the mail DesktopFormFactor", async () => {
    const broken = renderManifest("dev").replace(
      '<FunctionFile resid="Commands.Url" />',
      '<FunctionFile resid="Commands.Url" /><GetStarted><Title resid="x" /></GetStarted>',
    );
    expect(await manifestRefusal(broken)).toBeInstanceOf(
      ManifestValidationError,
    );
  });

  test("rejects a v1.1-only SupportsPinning inside a v1.0 Action", async () => {
    const broken = renderManifest("dev").replace(
      '<SourceLocation resid="Taskpane.Url" />',
      '<SourceLocation resid="Taskpane.Url" /><SupportsPinning>true</SupportsPinning>',
    );
    expect(await manifestRefusal(broken)).toBeInstanceOf(
      ManifestValidationError,
    );
  });

  test("does not advertise an unsupported mobile command surface", () => {
    const manifest = renderManifest("prod");

    expect(manifest).not.toContain("MobileFormFactor");
    expect(manifest).not.toContain("MobileMessageReadCommandSurface");
  });

  test("installs on the Mailbox floor on-premises Exchange supports", () => {
    expect(OUTLOOK_MAILBOX_FLOOR).toBe("1.5");
    for (const environment of ["dev", "prod"] as const) {
      const manifest = renderManifest(environment);

      // Every Mailbox minimum in the manifest is the floor, and nothing
      // above it: a higher one hides the add-in on on-premises mailboxes.
      expect(manifest.match(/MinVersion="[^"]*"/gu)).toEqual([
        'MinVersion="1.5"',
        'MinVersion="1.5"',
        'MinVersion="1.5"',
      ]);
      expect(manifest).toContain('<Set Name="Mailbox" MinVersion="1.5" />');
    }
  });

  test("checks every feature above the floor at runtime", () => {
    const [floorMajor, floorMinor] =
      OUTLOOK_MAILBOX_FLOOR.split(".").map(Number);
    for (const requirement of Object.values(OUTLOOK_FEATURE_REQUIREMENTS)) {
      if (requirement.name !== "Mailbox") {
        continue;
      }
      const [major, minor] = requirement.version.split(".").map(Number);
      // A feature at or below the floor would not need a runtime check;
      // listing one there means the floor or the table is wrong.
      expect(
        (major ?? 0) > (floorMajor ?? 0) ||
          ((major ?? 0) === (floorMajor ?? 0) &&
            (minor ?? 0) > (floorMinor ?? 0)),
      ).toBe(true);
    }
  });

  test("lets the dialog reach the API and web origins it signs in on", () => {
    const manifest = renderManifest("prod");

    for (const origin of [
      "https://outlook.stll.app",
      "https://api.stll.app",
      "https://my.stll.app",
    ]) {
      expect(manifest).toContain(`<AppDomain>${origin}</AppDomain>`);
    }
  });

  test("proxies a local API in development but names its real origin", () => {
    expect(resolveOutlookRuntimeConfig({ env: "dev", runtimeEnv: {} })).toEqual(
      {
        apiFetchBase: "/api",
        apiOrigin: "http://localhost:3001",
        taskpaneOrigin: "https://localhost:3002",
        webOrigin: "http://localhost:3000",
      },
    );
  });

  test("uses a Marketplace-compatible release version", () => {
    const manifest = renderManifest("prod");

    expect(manifest).toContain("<Version>1.0.0.0</Version>");
  });

  test("applies custom deployment origins to the shared build configuration", () => {
    const runtimeEnv = {
      STELLA_API_ORIGIN: "https://api.example.test",
      STELLA_TASKPANE_ORIGIN: "https://outlook.example.test",
      STELLA_WEB_ORIGIN: "https://app.example.test",
    };
    const placeholders = resolveManifestPlaceholders("prod", runtimeEnv);

    expect(placeholders).toMatchObject({
      API_ORIGIN: "https://api.example.test",
      TASKPANE_ORIGIN: "https://outlook.example.test",
      WEB_ORIGIN: "https://app.example.test",
    });
    expect(
      resolveOutlookRuntimeConfig({
        env: "prod",
        placeholders,
        runtimeEnv,
      }),
    ).toEqual({
      apiFetchBase: "https://api.example.test",
      apiOrigin: "https://api.example.test",
      taskpaneOrigin: "https://outlook.example.test",
      webOrigin: "https://app.example.test",
    });
  });
});
