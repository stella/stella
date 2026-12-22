import { describe, expect, test } from "bun:test";

import { apiRoutes } from "@/api/api-routes";
import commitLibraryImport from "@/api/handlers/library/imports/create";
import inspectLibraryImport from "@/api/handlers/library/imports/previews/create";
import { admitApiAccessTokenRoute } from "@/api/lib/auth/api-access-token";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

import { parseCapabilityCatalog } from "../../../../../../packages/cli/src/capability-catalog-load";
import { LIBRARY_IMPORT_CAPABILITY_TIMEOUT_MS } from "../../../../../../packages/cli/src/import-library";

const capabilityCatalog = parseCapabilityCatalog(repositoryCapabilityCatalog);
if (capabilityCatalog === null) {
  throw new TypeError("Invalid capability catalog");
}

const EXPECTED_PRESIGNED_CAPABILITIES = [
  "library.imports.uploads.create",
  "library.imports.uploads.previews.create",
  "library.imports.uploads.commits.create",
  "library.works.collections.update",
] as const;

describe("library import CLI and OAuth boundary contract", () => {
  test("admitApiAccessTokenRoute rejects every mounted REST library import route", () => {
    const mountedImportRoutes = apiRoutes.filter(({ path }) =>
      path.startsWith("/v1/library/imports"),
    );
    expect(mountedImportRoutes.length).toBeGreaterThanOrEqual(5);

    const scopes = ["stella:knowledge_write", "stella:read", "stella:write"];
    for (const { method, path } of mountedImportRoutes) {
      expect(
        admitApiAccessTokenRoute({
          method,
          route: path,
          scopes,
        }),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("presigned library import capabilities are registered as write capabilities with knowledge_write scope", () => {
    for (const id of EXPECTED_PRESIGNED_CAPABILITIES) {
      const entry = capabilityCatalog.find(
        (capability) => capability.id === id,
      );
      expect(entry).toBeDefined();
      expect(entry?.access).toBe("write");
      expect(entry?.scope).toBe("stella:knowledge_write");
    }
  });

  test("the CLI waits exactly as long as each endpoint declares", () => {
    for (const [id, timeoutMs] of Object.entries(
      LIBRARY_IMPORT_CAPABILITY_TIMEOUT_MS,
    )) {
      const entry = capabilityCatalog.find(
        (capability) => capability.id === id,
      );
      expect({ id, timeoutMs: entry?.requestTimeoutMs }).toEqual({
        id,
        timeoutMs,
      });
    }
  });

  test("multipart library import handlers declare complete presigned alternatives", () => {
    expect(inspectLibraryImport.config.transport).toMatchObject({
      type: "file-input",
      alternative: {
        type: "complete",
        via: [
          "library.imports.uploads.create",
          "library.imports.uploads.previews.create",
        ],
      },
    });
    expect(commitLibraryImport.config.transport).toMatchObject({
      type: "file-input",
      alternative: {
        type: "complete",
        via: [
          "library.imports.uploads.create",
          "library.imports.uploads.commits.create",
        ],
      },
    });
  });
});
