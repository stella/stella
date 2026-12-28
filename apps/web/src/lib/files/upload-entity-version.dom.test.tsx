import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { resolveSavedPdfSignTarget } from "@/components/inspector/pdf-signing.logic";
import type { api } from "@/lib/api";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { uploadEntityVersion } = await import("./upload-entity-version");
const { hasActiveUpload } = await import("./active-uploads");
const { toSafeId } = await import("@/lib/safe-id");
const { createPdfSigningHandoff, readSavedPdfSignTarget } =
  await import("@/components/inspector/pdf-signing");

const WORKSPACE_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000001",
);
const ENTITY_ID = toSafeId<"entity">("00000000-0000-4000-8000-000000000002");
const SAVED_VERSION_ID = toSafeId<"entityVersion">(
  "00000000-0000-4000-8000-000000000003",
);
const UPLOAD_ID = toSafeId<"pendingUpload">(
  "00000000-0000-4000-8000-000000000004",
);
const UPLOAD_PATH = `/v1/uploads/${WORKSPACE_ID}`;
const ENTITY_PATH = `/v1/entities/${WORKSPACE_ID}/entity/${ENTITY_ID}`;
const COMPETING_VERSION_ID = toSafeId<"entityVersion">(
  "00000000-0000-4000-8000-000000000006",
);
const SAVED_FIELD_ID = toSafeId<"field">(
  "00000000-0000-4000-8000-000000000007",
);
const COMPETING_FIELD_ID = toSafeId<"field">(
  "00000000-0000-4000-8000-000000000008",
);
const PROPERTY_ID = toSafeId<"property">(
  "00000000-0000-4000-8000-000000000009",
);
const SAVED_PROPERTY_ID = toSafeId<"property">(
  "00000000-0000-4000-8000-000000000012",
);
const SAVED_FILE_ID = "00000000-0000-4000-8000-000000000005";
const UNCHANGED_FILE_ID = "00000000-0000-4000-8000-000000000013";
const UNCHANGED_FIELD_ID = toSafeId<"field">(
  "00000000-0000-4000-8000-000000000011",
);

type UploadEndpoint = ReturnType<ReturnType<typeof api.uploads>>;
type FinalizedUploadResult = NonNullable<
  Awaited<ReturnType<UploadEndpoint["finalize"]["post"]>>["data"]
>["finalizedResult"];

afterEach(() => {
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

test("a signing handoff targets the saved PDF even when another version becomes current", async () => {
  const pdf = new PdfFixture();
  pdf.addPage({ width: 200, height: 300 });
  const savedBytes = new Uint8Array(pdf.bytes());
  const file = new File([savedBytes], "saved.pdf", { type: "application/pdf" });
  let currentVersionId = SAVED_VERSION_ID;
  const field = ({
    id,
    propertyId,
    fileId,
  }: {
    id: typeof SAVED_FIELD_ID;
    propertyId: typeof PROPERTY_ID;
    fileId: string;
  }) =>
    ({
      id,
      propertyId,
      content: {
        type: "file",
        id: fileId,
        mimeType: "application/pdf",
      },
    }) satisfies Parameters<
      typeof resolveSavedPdfSignTarget
    >[0]["fields"][number];
  const requests: { method: string; path: string }[] = [];
  const handoffs: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      requests.push({ method: request.method, path: pathname });
      if (pathname === `${UPLOAD_PATH}/presign`) {
        return Response.json({
          uploadId: UPLOAD_ID,
          url: "https://storage.example.test/saved-pdf",
          headers: { "Content-Type": "application/pdf" },
        });
      }
      if (pathname === "/saved-pdf") {
        expect(request.method).toBe("PUT");
        expect(new Uint8Array(await request.arrayBuffer())).toEqual(savedBytes);
        return new Response(null, { status: 200 });
      }
      if (pathname === `${UPLOAD_PATH}/${UPLOAD_ID}/finalize`) {
        currentVersionId = COMPETING_VERSION_ID;
        return Response.json({
          finalizedResult: {
            type: "entity_version",
            entityId: ENTITY_ID,
            entityVersionId: SAVED_VERSION_ID,
            versionNumber: 2,
            fileId: SAVED_FILE_ID,
            fileName: "saved.pdf",
          } satisfies FinalizedUploadResult,
        });
      }
      if (pathname === `${ENTITY_PATH}/versions/${SAVED_VERSION_ID}`) {
        return Response.json({
          id: SAVED_VERSION_ID,
          versionNumber: 2,
          stamp: null,
          createdAt: "2026-10-01T12:00:00.000Z",
          fields: [
            field({
              id: UNCHANGED_FIELD_ID,
              propertyId: PROPERTY_ID,
              fileId: UNCHANGED_FILE_ID,
            }),
            field({
              id: SAVED_FIELD_ID,
              propertyId: SAVED_PROPERTY_ID,
              fileId: SAVED_FILE_ID,
            }),
          ],
        });
      }
      if (pathname === ENTITY_PATH) {
        return Response.json({
          currentVersionId,
          fields: [
            field({
              id: COMPETING_FIELD_ID,
              propertyId: SAVED_PROPERTY_ID,
              fileId: SAVED_FILE_ID,
            }),
          ],
        });
      }
      if (pathname === `/v1/entities/${WORKSPACE_ID}/pdf-signing-handoffs`) {
        handoffs.push(await request.json());
        return Response.json({
          deepLinkUrl: "stella://pdf-signing/fixture",
          expiresAt: "2026-10-01T12:02:00.000Z",
          sessionId: "00000000-0000-4000-8000-000000000010",
        });
      }
      return panic("Unexpected version-upload request", pathname);
    },
    { preconnect: () => undefined },
  );
  const result = await uploadEntityVersion({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
    file,
  });
  expect(result).toEqual({
    type: "uploaded",
    entityVersionId: SAVED_VERSION_ID,
    fileId: SAVED_FILE_ID,
  });
  expect(currentVersionId).toBe(COMPETING_VERSION_ID);
  if (result.type !== "uploaded") {
    panic("The saved PDF upload was unexpectedly cancelled");
  }
  const savedTarget = await readSavedPdfSignTarget({
    entityVersionId: result.entityVersionId,
    fileId: result.fileId,
    target: {
      entityId: ENTITY_ID,
      fieldId: UNCHANGED_FIELD_ID,
      propertyId: PROPERTY_ID,
      workspaceId: WORKSPACE_ID,
    },
  });
  if (savedTarget === null) {
    panic("The saved PDF has no signing target");
  }
  expect(savedTarget.fieldId).toBe(SAVED_FIELD_ID);
  expect(savedTarget.propertyId).toBe(SAVED_PROPERTY_ID);
  await createPdfSigningHandoff(savedTarget);
  expect(handoffs).toEqual([
    {
      entityId: ENTITY_ID,
      fieldId: SAVED_FIELD_ID,
      propertyId: SAVED_PROPERTY_ID,
    },
  ]);
  expect(requests).toEqual([
    { method: "POST", path: `${UPLOAD_PATH}/presign` },
    { method: "PUT", path: "/saved-pdf" },
    { method: "POST", path: `${UPLOAD_PATH}/${UPLOAD_ID}/finalize` },
    { method: "GET", path: `${ENTITY_PATH}/versions/${SAVED_VERSION_ID}` },
    {
      method: "POST",
      path: `/v1/entities/${WORKSPACE_ID}/pdf-signing-handoffs`,
    },
  ]);
  expect(hasActiveUpload()).toBe(false);
});

test("a version whose finalize reply is lost is stored by one upload", async () => {
  const file = new File(["second version"], "saved.pdf", {
    type: "application/pdf",
  });
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      const isRepeated = requests.includes(pathname);
      requests.push(pathname);
      switch (pathname) {
        case `${UPLOAD_PATH}/presign`:
          return Response.json({
            uploadId: UPLOAD_ID,
            url: "https://storage.example.test/saved-pdf",
            headers: { "Content-Type": "application/pdf" },
          });
        case "/saved-pdf":
          return new Response(null, { status: 200 });
        case `${UPLOAD_PATH}/${UPLOAD_ID}/finalize`:
          if (!isRepeated) {
            throw new TypeError("Failed to fetch");
          }
          return Response.json({
            finalizedResult: {
              type: "entity_version",
              entityId: ENTITY_ID,
              entityVersionId: SAVED_VERSION_ID,
              versionNumber: 2,
              fileId: SAVED_FILE_ID,
              fileName: "saved.pdf",
            } satisfies FinalizedUploadResult,
          });
        default:
          return panic("Unexpected version-upload request", pathname);
      }
    },
    { preconnect: () => undefined },
  );
  expect(
    await uploadEntityVersion({
      workspaceId: WORKSPACE_ID,
      entityId: ENTITY_ID,
      file,
    }),
  ).toEqual({
    type: "uploaded",
    entityVersionId: SAVED_VERSION_ID,
    fileId: SAVED_FILE_ID,
  });
  expect(requests).toEqual([
    `${UPLOAD_PATH}/presign`,
    "/saved-pdf",
    `${UPLOAD_PATH}/${UPLOAD_ID}/finalize`,
    `${UPLOAD_PATH}/${UPLOAD_ID}/finalize`,
  ]);
});
