import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { Temporal } from "@stll/time";

import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiUploadDocxVersion,
  E2E_API_ORIGIN,
} from "../../helpers/api";
import {
  plainDocumentText,
  readDocumentHistory,
  readDocumentXml,
} from "../../helpers/docx";
import {
  LIBRARY_NAME,
  SITE_NAME,
  startLocalMicrosoftServer,
} from "../../helpers/local-microsoft-server";
import { test } from "../../helpers/own-organization-test";
import type { ApiOk } from "../../helpers/route-mock";
import { openSavedView } from "../../helpers/saved-views";
import { expectSharepointOff } from "../../helpers/sharepoint-off";
import { allowOnlyStackRequests } from "../../helpers/stack-only-network";
import { expect } from "../../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../../helpers/wait-budgets";
import { createTestWorkspace } from "../../helpers/workspace";
import { CORE_WORKFLOW } from "../workflows";

type SharepointAccess = ApiOk<"v1/sharepoint/connection", "get">;
type SharepointConflicts = ApiOk<
  "v1/sharepoint/conflicts/:workspaceId/:entityId",
  "get"
>;

const MICROSOFT_SIGN_IN = "https://login.microsoftonline.com";
const CONNECTIONS_PATH = "/settings/account/connections";
const FILE_NAME = "engagement-letter.docx";
const INITIAL_TEXT = "Engagement letter version one from SharePoint.";
const UPDATED_TEXT = "Engagement letter version two from SharePoint.";
const REMOTE_EDITED_TEXT = "Engagement letter edited meanwhile in SharePoint.";
const LOCAL_EDITED_TEXT = "Engagement letter edited meanwhile in stella.";
const CHANGED_IN_BOTH =
  "The file changed in SharePoint before a version saved here reached it.";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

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

const readAccess = async (request: APIRequestContext) =>
  await apiGet<SharepointAccess>(request, "/sharepoint/connection");

/**
 * The member connects their own Microsoft account. Microsoft's consent page is
 * not opened: its address is taken, and the browser goes where Microsoft would
 * send it after a yes.
 */
const connectAccount = async (
  page: Page,
  action: "Connect" | "Allow saving" | "Reconnect",
) => {
  const [asked] = await Promise.all([
    page.waitForRequest(
      (request) => new URL(request.url()).origin === MICROSOFT_SIGN_IN,
      ready,
    ),
    sharepointRow(page)
      .getByRole("button", { name: action, exact: true })
      .click(ready),
  ]);
  const consent = new URL(asked.url()).searchParams;
  const answer = new URL(
    consent.get("redirect_uri") ?? panic("Microsoft got no return address"),
  );
  answer.searchParams.set("code", "ms-auth-code-1");
  answer.searchParams.set(
    "state",
    consent.get("state") ?? panic("Microsoft got no state"),
  );
  await page.goto(answer.toString(), { waitUntil: "commit" });
  await expect(
    page.getByText("SharePoint and OneDrive connected", { exact: true }),
  ).toBeVisible(ready);
  await expect(page).toHaveURL(new RegExp(`${CONNECTIONS_PATH}$`, "u"), ready);
};

/** The one connection row about SharePoint; other accounts have their own. */
const sharepointRow = (page: Page) =>
  page
    .locator('[data-slot="item-row"]')
    .filter({ hasText: "SharePoint and OneDrive" });

type OpenLinkedFileOptions = {
  page: Page;
  path: string;
};

/** Opens the document's versions, where its linked file is kept. */
const openLinkedFile = async ({ page, path }: OpenLinkedFileOptions) => {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await openSavedView(page, "Table", ready);
  await page
    .getByRole("button", { exact: true, name: FILE_NAME })
    .filter({ hasText: FILE_NAME })
    .click(ready);
  const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
  const bar = pane.locator('[data-slot="inspector-facet-bar"]:visible');
  const history = bar.getByRole("tab", { name: "Version history" });
  const overflow = bar.locator(
    '[data-slot="inspector-facet-overflow-trigger"]',
  );
  await history.or(overflow).first().click(ready);
  const menu = page.getByRole("menuitem", { name: "Version history" });
  const linked = pane.getByRole("region", { name: "Linked file", exact: true });
  await expect(menu.or(linked).first()).toBeVisible(ready);
  if (await menu.isVisible()) {
    await menu.click(ready);
  }
  await expect(linked).toBeVisible(ready);
  return linked;
};

test(
  "a SharePoint file is imported, kept up to date, never overwritten, and closed off by disconnecting",
  { tag: CORE_WORKFLOW.sharepoint },
  async ({ browserErrors, page, request }) => {
    expectSharepointOff(browserErrors);
    const matter = await createTestWorkspace(request, "sharepoint-sync-matter");
    const matterPath = `/workspaces/${matter.id}/${matter.viewId}`;
    const stoppedOrigins = await allowOnlyStackRequests(page.context(), {
      expected: MICROSOFT_SIGN_IN,
    });
    const microsoft = await startLocalMicrosoftServer({
      id: "sp-item-engagement-1",
      name: FILE_NAME,
      versionTag: '"etag-v1"',
      cTag: '"ctag-v1"',
      bytes: await buildDocxBuffer(INITIAL_TEXT),
      lastModifiedDateTime: Temporal.Now.instant().toString(),
    });

    try {
      await test.step("an admin allows SharePoint, a member connects", async () => {
        await page.goto("/settings/organization/connections", {
          waitUntil: "domcontentloaded",
        });
        const allow = page.getByRole("switch", {
          name: "Allow SharePoint and OneDrive",
          exact: true,
        });
        await expect(allow).toHaveAttribute("aria-checked", "false", ready);
        await allow.click(ready);
        // Allowing SharePoint also allows saving back to it.
        await expect(
          page.getByRole("switch", {
            name: "Allow saving to SharePoint and OneDrive",
            exact: true,
          }),
        ).toHaveAttribute("aria-checked", "true", ready);
        await page.goto(CONNECTIONS_PATH, { waitUntil: "domcontentloaded" });
        await connectAccount(page, "Connect");
        // Reading comes first; Microsoft is asked for writing on its own.
        await connectAccount(page, "Allow saving");
        expect((await readAccess(request)).connection?.capabilities).toEqual(
          expect.arrayContaining(["files.read", "files.readwrite"]),
        );
      });

      const entityId =
        await test.step("the file is imported into the matter", async () => {
          await page.goto(matterPath, { waitUntil: "domcontentloaded" });
          await page
            .getByRole("button", {
              name: "From SharePoint or OneDrive",
              exact: true,
            })
            .click(ready);
          const dialog = page.getByRole("dialog", {
            name: "Import from SharePoint or OneDrive",
          });
          for (const place of [SITE_NAME, LIBRARY_NAME]) {
            await dialog.getByRole("button", { name: place }).click(ready);
          }
          await dialog
            .getByRole("checkbox", { name: FILE_NAME, exact: true })
            .click(ready);
          await dialog
            .getByRole("button", { name: "Import", exact: true })
            .click(ready);
          await expect(dialog).toBeHidden(ready);
          const tree = await apiPost<
            ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
          >(request, `/entities/${matter.id}/filesystem-tree`, {});
          return (
            tree.items.find(({ name }) => name === FILE_NAME)?.entityId ??
            panic("The imported file is not in the matter")
          );
        });

      const entityPath = `/entities/${matter.id}/entity/${entityId}`;
      const linkPath = `/sharepoint/links/${matter.id}/${entityId}`;
      /** The text of every version stella keeps, the newest first. */
      const readTexts = async (path = entityPath) => {
        const { versions } = await readDocumentHistory(request, path);
        return await Promise.all(
          versions.map(async ({ file }) =>
            plainDocumentText(
              await readDocumentXml(
                await apiDownloadFileField(
                  request,
                  matter.id,
                  file?.fieldId ?? panic("A version has no file"),
                ),
              ),
            ),
          ),
        );
      };
      const checkForChanges = async (status: number) => {
        const linked = await openLinkedFile({ page, path: matterPath });
        const [checked] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname === `/v1${linkPath}/sync`,
            ready,
          ),
          linked
            .getByRole("button", { name: "Check for changes", exact: true })
            .click(ready),
        ]);
        expect(checked.status()).toBe(status);
        return linked;
      };
      expect(await readTexts()).toEqual([INITIAL_TEXT]);

      await test.step("a change in SharePoint becomes the next version", async () => {
        microsoft.updateRemoteFile({
          versionTag: '"etag-v2"',
          cTag: '"ctag-v2"',
          bytes: await buildDocxBuffer(UPDATED_TEXT),
        });
        await checkForChanges(200);
        expect(await readTexts()).toEqual([UPDATED_TEXT, INITIAL_TEXT]);
      });

      await test.step("a change on both sides overwrites neither", async () => {
        const remoteBytes = await buildDocxBuffer(REMOTE_EDITED_TEXT);
        await apiUploadDocxVersion(request, {
          workspaceId: matter.id,
          entityId,
          file: {
            name: FILE_NAME,
            mimeType: DOCX_MIME_TYPE,
            buffer: await buildDocxBuffer(LOCAL_EDITED_TEXT),
          },
        });
        const linked = await openLinkedFile({ page, path: matterPath });
        const send = linked.getByRole("button", {
          name: "Send to SharePoint or OneDrive",
          exact: true,
        });
        await expect(send).toBeVisible(ready);
        microsoft.updateRemoteFile({
          versionTag: '"etag-v3"',
          cTag: '"ctag-v3"',
          bytes: remoteBytes,
        });
        browserErrors.expectCaptured(
          /status of 409 \(Conflict\).*\/v1\/sharepoint\/links\/[^/]+\/[^/]+\/push/u,
        );
        await send.click(ready);
        await expect(
          page.getByRole("dialog").getByText(CHANGED_IN_BOTH),
        ).toBeVisible(ready);

        // The open decision outlives the page that reported it.
        await openLinkedFile({ page, path: matterPath });
        const conflicts = await apiGet<SharepointConflicts>(
          request,
          `/sharepoint/conflicts/${matter.id}/${entityId}`,
        );
        expect(conflicts.items).toHaveLength(1);
        expect(microsoft.committedPushes()).toBe(0);
        expect(microsoft.currentFile().bytes.equals(remoteBytes)).toBe(true);
        expect(await readTexts()).toEqual(
          expect.arrayContaining([
            LOCAL_EDITED_TEXT,
            UPDATED_TEXT,
            INITIAL_TEXT,
          ]),
        );
      });

      await test.step("the member keeps both texts", async () => {
        const documents = async () => {
          const tree = await apiPost<
            ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
          >(request, `/entities/${matter.id}/filesystem-tree`, {});
          return tree.items.map((item) => item.entityId);
        };
        const readConflicts = async () => {
          const { items } = await apiGet<SharepointConflicts>(
            request,
            `/sharepoint/conflicts/${matter.id}/${entityId}`,
          );
          return items;
        };
        const versionsBefore = await readTexts();
        const documentsBefore = new Set(await documents());
        const linked = await openLinkedFile({ page, path: matterPath });
        const choose = linked.getByRole("button", {
          name: "Choose",
          exact: true,
        });
        await choose.click(ready);
        await page
          .getByRole("dialog", { name: "Choose what to keep" })
          .getByRole("button", { name: "Keep both", exact: true })
          .click(ready);
        await expect(
          page.getByText("Your version was copied into a new document.", {
            exact: true,
          }),
        ).toBeVisible(ready);
        expect(await readConflicts(), "the decision is asked once").toEqual([]);

        await openLinkedFile({ page, path: matterPath });
        await expect(choose).toHaveCount(0);
        expect(await readConflicts()).toEqual([]);
        const added = (await documents()).filter(
          (id) => !documentsBefore.has(id),
        );
        expect(added, "one new document holds the copy").toHaveLength(1);
        expect(
          await readTexts(
            `/entities/${matter.id}/entity/${added.at(0) ?? panic("No copy")}`,
          ),
          "the copy holds the text saved here",
        ).toEqual([LOCAL_EDITED_TEXT]);
        expect(await readTexts(), "the document keeps every version").toEqual(
          expect.arrayContaining(versionsBefore),
        );
        expect(microsoft.committedPushes()).toBe(0);
      });

      await test.step("a file the account may no longer open says so", async () => {
        const before = await readTexts();
        microsoft.denyFile();
        browserErrors.expectCaptured(
          /status of 403 \(Forbidden\).*\/v1\/sharepoint\/links\/[^/]+\/[^/]+\/sync/u,
        );
        const linked = await checkForChanges(403);
        await expect(
          page.getByText(
            "Microsoft denied access to this site, library or file.",
          ),
        ).toBeVisible(ready);
        // What the member can do about it, beside the file.
        for (const next of ["Stop keeping up to date", "Unlink file"]) {
          await expect(
            linked.getByRole("button", { name: next, exact: true }),
          ).toBeEnabled(ready);
        }
        expect(await readTexts()).toEqual(before);
        microsoft.allowFile();
      });

      await test.step("an expired sign-in asks to reconnect", async () => {
        microsoft.expireToken({ rejectRefreshToken: true });
        browserErrors.expectCaptured(
          /status of 409 \(Conflict\).*\/v1\/sharepoint\/links\/[^/]+\/[^/]+\/sync/u,
        );
        await checkForChanges(409);
        const { connection } = await readAccess(request);
        expect(connection?.status).toBe("reconnect_required");
        expect(microsoft.committedPushes()).toBe(0);
        await page.goto(CONNECTIONS_PATH, { waitUntil: "domcontentloaded" });
        await expect(
          sharepointRow(page).getByText("Sign-in expired", { exact: true }),
        ).toBeVisible(ready);
        await connectAccount(page, "Reconnect");
      });

      await test.step("disconnecting closes SharePoint off and keeps the documents", async () => {
        const drives = `${E2E_API_ORIGIN}/v1/sharepoint/drives`;
        const before = await readTexts();
        // Readable up to here, so the refusal below comes from disconnecting.
        expect((await request.get(drives)).status()).toBe(200);
        await sharepointRow(page)
          .getByRole("button", { name: "Disconnect", exact: true })
          .click(ready);
        await page
          .getByRole("dialog", { name: "Disconnect SharePoint and OneDrive?" })
          .getByRole("button", { name: "Disconnect", exact: true })
          .click(ready);
        await expect(
          page.getByText("SharePoint and OneDrive disconnected", {
            exact: true,
          }),
        ).toBeVisible(ready);
        await expect(
          sharepointRow(page).getByRole("button", {
            name: "Connect",
            exact: true,
          }),
        ).toBeVisible(ready);

        const answered = microsoft.answered();
        for (const refused of [
          await request.get(drives),
          await request.get(`${E2E_API_ORIGIN}/v1/sharepoint/sites`),
          await request.post(`${E2E_API_ORIGIN}/v1${linkPath}/sync`),
        ]) {
          expect(refused.status()).toBe(404);
          expect(await refused.json()).toMatchObject({
            code: "sharepoint_not_connected",
          });
        }
        expect(microsoft.answered()).toEqual(answered);
        expect(await readTexts()).toEqual(before);
        expect((await readAccess(request)).connection).toBeNull();
      });

      // Everything asked for was answered here, and nothing asked elsewhere.
      expect(microsoft.unanswered()).toEqual([]);
      expect(microsoft.refusedHosts()).toEqual([]);
      expect(stoppedOrigins()).toEqual([]);
    } finally {
      await microsoft.close();
    }
  },
);
