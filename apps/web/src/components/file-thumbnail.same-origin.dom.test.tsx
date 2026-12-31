import { expect, test } from "bun:test";

// The hosted shape: the browser reaches the API through the web app's own
// `/api` mount, so a thumbnail element loads its API URL itself and renders
// exactly as it did before storage links existed.
const APP_ORIGIN = "https://app.example.test";
Object.assign(import.meta.env, {
  VITE_API_URL: "https://api.example.test",
  VITE_BROWSER_API_URL: `${APP_ORIGIN}/api`,
  VITE_PUBLIC_APP_URL: APP_ORIGIN,
});

const { renderToStaticMarkup } = await import("react-dom/server");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { browserApiOrigin } = await import("@/lib/api-origins");
const { EntityKindIcon } =
  await import("@/components/workspaces/entity-kind-icon");
const { RecentFileIcon } = await import("@/components/search-dialog-results");
const { toSafeId } = await import("@/lib/safe-id");
const { entityOptions } = await import("@/lib/workspaces/queries/entities");

const withClient =
  (client: InstanceType<typeof QueryClient>) =>
  ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

test("the deployment reaches the API on the page's own origin", () => {
  expect(browserApiOrigin()).toBe("same-origin");
});

// The image sits next to the file name, so it takes the icon's box and adds
// no second accessible name to the row.
test("an image with a preview draws it, decorative, in the icon's box", () => {
  const client = new QueryClient();
  const Rendered = withClient(client);
  const markup = renderToStaticMarkup(
    <Rendered>
      <EntityKindIcon
        className="size-4 shrink-0"
        fileName="scan.png"
        kind="document"
        mimeType="image/png"
        thumbnail={{
          fieldId: "field_scan",
          hasThumbnail: true,
          workspaceId: "matter_lease",
        }}
      />
    </Rendered>,
  );

  expect(markup).toStartWith("<img");
  expect(markup).toContain('alt=""');
  expect(markup).toContain('loading="lazy"');
  expect(markup).toContain('decoding="async"');
  expect(markup).toContain(
    `src="${APP_ORIGIN}/api/v1/files/matter_lease/thumbnail/field_scan"`,
  );
  // The caller's box classes land once, on the image itself.
  expect(markup.match(/size-4 shrink-0/gu)).toHaveLength(1);
  expect(markup).not.toContain("data-thumbnail");
  // No storage link is asked for: the only link query is the disabled one.
  expect(
    client
      .getQueryCache()
      .findAll({ queryKey: ["storage-link"] })
      .map(({ queryKey }) => queryKey),
  ).toEqual([["storage-link", null, 0]]);
});

test("a recent image file draws the thumbnail of its own file field", () => {
  const client = new QueryClient();
  const recent = {
    entityId: "entity_lease_scan",
    workspaceId: "matter_lease",
    workspaceName: "Nájem Vinohrady",
    title: "Předávací protokol",
    fileFieldId: "field_scan",
    filePropertyId: "property_scan",
    mimeType: "image/png",
    openedAt: "2026-09-30T00:00:00.000Z",
  } as const;
  client.setQueryData(
    entityOptions(recent.workspaceId, recent.entityId).queryKey,
    {
      entityId: toSafeId<"entity">(recent.entityId),
      kind: "document",
      name: recent.title,
      currentVersionId: toSafeId<"entityVersion">("version_lease_scan"),
      currentVersionNumber: 1,
      currentVersionCreatedAt: recent.openedAt,
      currentVersionReference: null,
      extractionFileFieldId: null,
      hasUnsavedCopies: false,
      emailFilingRefusal: null,
      fields: [
        {
          id: toSafeId<"field">(recent.fileFieldId),
          propertyId: toSafeId<"property">(recent.filePropertyId),
          content: {
            type: "file",
            version: 1,
            id: "file_lease_scan",
            fileName: "protokol.png",
            mimeType: "image/png",
            sizeBytes: 100,
            encrypted: false,
            sha256Hex: "sha_lease_scan",
            pdfFileId: null,
            thumbnailFileId: "thumb_lease_scan",
          },
        },
      ],
    },
  );
  const Rendered = withClient(client);
  const markup = renderToStaticMarkup(
    <Rendered>
      <RecentFileIcon file={recent} />
    </Rendered>,
  );

  expect(markup).toContain(
    `src="${APP_ORIGIN}/api/v1/files/matter_lease/thumbnail/field_scan"`,
  );
  client.clear();
});
