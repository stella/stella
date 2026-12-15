import { describe, expect, test } from "bun:test";

import commitLibraryImport from "@/api/handlers/library/imports/create";
import inspectLibraryImport from "@/api/handlers/library/imports/previews/create";
import { admitApiAccessTokenRoute } from "@/api/lib/auth/api-access-token";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

import { parseCapabilityCatalog } from "../../../../../../packages/cli/src/capability-catalog-load";

const capabilityCatalog = parseCapabilityCatalog(repositoryCapabilityCatalog);
if (capabilityCatalog === null) {
  throw new TypeError("Invalid capability catalog");
}

const LIBRARY_IMPORT_REST_ROUTES = [
  "/v1/library/imports/preview",
  "/v1/library/imports/commit",
  "/v1/library/imports/uploads",
  "/v1/library/imports/uploads/previews",
  "/v1/library/imports/uploads/commit",
] as const;

const EXPECTED_PRESIGNED_CAPABILITIES = [
  "library.imports.uploads.create",
  "library.imports.uploads.previews.create",
  "library.imports.uploads.commits.create",
  "library.works.collections.update",
] as const;

describe("library import CLI and OAuth boundary contract", () => {
  test("admitApiAccessTokenRoute rejects all REST library import routes", () => {
    const scopes = ["stella:knowledge_write", "stella:read", "stella:write"];
    for (const route of LIBRARY_IMPORT_REST_ROUTES) {
      expect(
        admitApiAccessTokenRoute({
          method: "POST",
          route,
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
