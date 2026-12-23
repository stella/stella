import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex } from "@stll/sha256/node";
import { Temporal } from "@stll/time";

import { apiGet, apiPost, apiWrite, E2E_API_ORIGIN } from "../helpers/api";
import { startLocalMicrosoftServer } from "../helpers/local-microsoft-server";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type SharepointConnection = ApiOk<"v1/sharepoint/connection", "get">;
type SharepointConflicts = ApiOk<
  "v1/sharepoint/conflicts/:workspaceId/:entityId",
  "get"
>;
type EntityVersions = ApiOk<
  "v1/entities/:workspaceId/entity/:entityId/versions",
  "get"
>;

const REMOTE_FILE_ID = "sp-item-engagement-1";
const REMOTE_FILE_NAME = "engagement-letter.docx";
const INITIAL_TEXT = "Engagement letter version one from SharePoint.";
const REMOTE_EDITED_TEXT =
  "Engagement letter edited concurrently in SharePoint.";
const LOCAL_EDITED_TEXT = "Engagement letter edited concurrently in stella.";

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const buildDocxBuffer = async (text: string): Promise<Buffer> => {
  const zip = new ZipArchive();
  zip.set("[Content_Types].xml", CONTENT_TYPES_XML);
  zip.set("_rels/.rels", ROOT_RELS_XML);
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>
</w:document>`,
  );
  return Buffer.from(await zip.generate({ compression: "store" }));
};

test(
  "SharePoint link, import, concurrent edit push conflict, and expired token handling",
  { tag: CORE_WORKFLOW.sharepoint },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "sharepoint-sync-matter");

    const configuredPort = Number(
      process.env["E2E_SHAREPOINT_TEST_SERVER_PORT"] ?? "0",
    );
    const microsoft = await startLocalMicrosoftServer({
      port: Number.isFinite(configuredPort) ? configuredPort : 0,
      initialFile: {
        id: REMOTE_FILE_ID,
        name: REMOTE_FILE_NAME,
        versionTag: '"etag-v1"',
        cTag: '"ctag-v1"',
        bytes: await buildDocxBuffer(INITIAL_TEXT),
        lastModifiedDateTime: Temporal.Now.instant().toString(),
      },
    });

    try {
      // Enable SharePoint and saving back to SharePoint in organization settings.
      await page.goto("/settings/organization/connections", {
        waitUntil: "commit",
      });
      const enableSwitch = page.getByRole("switch", {
        name: "Allow SharePoint and OneDrive",
        exact: true,
      });
      await expect(enableSwitch).toBeVisible(ready);
      if ((await enableSwitch.getAttribute("aria-checked")) !== "true") {
        await enableSwitch.click(ready);
      }
      await apiWrite(request, {
        method: "put",
        path: "v1/sharepoint/capabilities",
        body: { capabilities: ["files.read", "files.readwrite"] },
      });

      // Connect the user's Microsoft account through the local Microsoft OAuth server.
      await page.goto("/settings/account/connections", { waitUntil: "commit" });
      const sharepointRow = page
        .getByRole("listitem")
        .filter({ hasText: "SharePoint and OneDrive" });
      await sharepointRow
        .getByRole("button", { name: "Connect", exact: true })
        .click(ready);
      await expect(page).toHaveURL(/\/settings\/account\/connections/u, ready);
      await expect(
        sharepointRow.getByText("Connected", { exact: true }),
      ).toBeVisible(ready);

      // Import the SharePoint file into the matter as a synced link.
      await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      const importMenuButton = page.getByRole("button", {
        name: /SharePoint/u,
      });
      await expect(importMenuButton.first()).toBeVisible(ready);
      await importMenuButton.first().click(ready);

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible(ready);
      await dialog.getByText(REMOTE_FILE_NAME, { exact: true }).click(ready);
      await dialog.getByRole("button", { name: /^Import/u }).click(ready);
      await expect(dialog).toBeHidden(ready);
      await expect(page.getByText(REMOTE_FILE_NAME)).toBeVisible(ready);

      // Locate the imported entity ID from the matter tree.
      const tree = await apiPost<
        ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
      >(request, `/entities/${matter.id}/filesystem-tree`, {});
      const imported =
        tree.items.find(({ name }) => name === REMOTE_FILE_NAME) ??
        panic("Imported SharePoint document was not found in the matter tree");

      // Change BOTH sides: advance the remote SharePoint file and upload a new local version.
      const remoteBytes = await buildDocxBuffer(REMOTE_EDITED_TEXT);
      microsoft.updateRemoteFile({
        versionTag: '"etag-v2-remote"',
        cTag: '"ctag-v2-remote"',
        bytes: remoteBytes,
      });

      const localBytes = await buildDocxBuffer(LOCAL_EDITED_TEXT);
      const digest = sha256Hex(localBytes);
      const presigned = await apiWrite(request, {
        method: "post",
        path: "v1/uploads/:workspaceId/presign",
        params: { workspaceId: matter.id },
        body: {
          purpose: "entity_version",
          entityId: imported.entityId,
          name: REMOTE_FILE_NAME,
          mimeType: DOCX_MIME_TYPE,
          size: localBytes.length,
          sha256Hex: digest,
        },
      });
      const putObject = await request.put(presigned.url, {
        data: localBytes,
        headers: presigned.headers,
      });
      expect(putObject.ok()).toBe(true);
      await apiWrite(request, {
        method: "post",
        path: "v1/uploads/:workspaceId/:uploadId/finalize",
        params: { workspaceId: matter.id, uploadId: presigned.uploadId },
        body: {},
      });

      // Push the local version via the send button so If-Match is checked against SharePoint.
      await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      await page.getByText(REMOTE_FILE_NAME, { exact: true }).click(ready);
      await page
        .getByRole("button", {
          name: "Send to SharePoint or OneDrive",
          exact: true,
        })
        .click(ready);

      await expect(
        page.getByText(
          "The file changed in SharePoint before a version saved here reached it.",
        ),
      ).toBeVisible(ready);

      // Reload and independently verify the conflict and that neither side was overwritten.
      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByText(
          "The file changed in SharePoint before a version saved here reached it.",
        ),
      ).toBeVisible(ready);

      const conflicts = await apiGet<SharepointConflicts>(
        request,
        `/sharepoint/conflicts/${matter.id}/${imported.entityId}`,
      );
      expect(conflicts.conflicts.length).toBeGreaterThanOrEqual(1);
      expect(microsoft.committedPushes()).toBe(0);
      expect(microsoft.currentFile().bytes.equals(remoteBytes)).toBe(true);

      const versions = await apiGet<EntityVersions>(
        request,
        `/entities/${matter.id}/entity/${imported.entityId}/versions`,
      );
      expect(versions.versions.length).toBeGreaterThanOrEqual(2);

      // Interruption: Microsoft access and refresh tokens expire -> reconnect required, no overwrite.
      microsoft.expireToken({ rejectRefreshToken: true });
      const expiredSync = await request.post(
        `${E2E_API_ORIGIN}/v1/sharepoint/links/${matter.id}/${imported.entityId}/sync`,
      );
      expect(expiredSync.status()).toBe(409);

      const connection = await apiGet<SharepointConnection>(
        request,
        "/sharepoint/connection",
      );
      expect(connection.connection?.status).not.toBe("connected");
      expect(microsoft.committedPushes()).toBe(0);
    } finally {
      await microsoft.close();
    }
  },
);
