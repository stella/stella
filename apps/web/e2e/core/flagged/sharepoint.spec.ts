import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";
import { ZipArchive } from "@stll/docx-core/zip";
import { Temporal } from "@stll/time";

import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiUploadDocxVersion,
} from "../../helpers/api";
import {
  plainDocumentText,
  readDocumentHistory,
  readDocumentVersionIds,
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

type StartedWrite = ApiOk<
  "v1/sharepoint/links/:workspaceId/:entityId/push",
  "post"
>;
type SharepointAccess = ApiOk<"v1/sharepoint/connection", "get">;

const MICROSOFT_SIGN_IN = "https://login.microsoftonline.com";
const CONNECTIONS_PATH = "/settings/account/connections";
const FILE_NAME = "engagement-letter.docx";
const INITIAL_TEXT = "Engagement letter version one from SharePoint.";
const SENT_TEXT = "Engagement letter version three from stella.";
const SEND = "Send to SharePoint or OneDrive";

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
  action: "Connect" | "Allow saving",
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
  "a SharePoint file is imported, and a version saved here is written to it",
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
      /** The text of every version stella keeps, the newest first. */
      const readTexts = async () => {
        const { versions } = await readDocumentHistory(request, entityPath);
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
      expect(await readTexts()).toEqual([INITIAL_TEXT]);

      /** Saves a version in stella; answers the button that sends it on. */
      const addVersionToSend = async (text: string) => {
        const { versions } = await readDocumentHistory(request, entityPath);
        await apiUploadDocxVersion(request, {
          workspaceId: matter.id,
          entityId,
          expectedFieldId:
            versions.at(0)?.file?.fieldId ?? panic("The document has no file"),
          file: {
            name: FILE_NAME,
            mimeType: DOCX_MIME_TYPE,
            buffer: await buildDocxBuffer(text),
          },
        });
        const linked = await openLinkedFile({ page, path: matterPath });
        const send = linked.getByRole("button", { name: SEND, exact: true });
        await expect(send).toBeVisible(ready);
        return send;
      };

      await test.step("a version saved here is written to the file once", async () => {
        const send = await addVersionToSend(SENT_TEXT);
        const [started] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname.endsWith(`/${entityId}/push`),
            ready,
          ),
          send.click(ready),
        ]);
        const { run }: StartedWrite = await started.json();
        await expect(
          page.getByText("Current version saved to SharePoint or OneDrive.", {
            exact: true,
          }),
        ).toBeVisible(ready);
        expect(microsoft.committedPushes()).toBe(1);
        expect(
          plainDocumentText(
            await readDocumentXml(microsoft.currentFile().bytes),
          ),
        ).toBe(SENT_TEXT);
        const written = await apiGet<
          ApiOk<"v1/sharepoint/write-runs/:workspaceId/:runId", "get">
        >(request, `/sharepoint/write-runs/${matter.id}/${run.id}`);
        expect(written.run).toMatchObject({
          status: SHAREPOINT_WRITE_RUN_STATUS.completed,
          outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
        });

        // Read again, the file holds the current version: nothing to send.
        const linked = await openLinkedFile({ page, path: matterPath });
        await expect(
          linked.getByRole("button", {
            name: "Check for changes",
            exact: true,
          }),
        ).toBeVisible(ready);
        await expect(
          linked.getByRole("button", { name: SEND, exact: true }),
        ).toHaveCount(0);
        const { link } = await apiGet<
          ApiOk<"v1/sharepoint/links/:workspaceId/:entityId", "get">
        >(request, `/sharepoint/links/${matter.id}/${entityId}`);
        const [currentVersionId] = await readDocumentVersionIds(
          request,
          entityPath,
        );
        expect(currentVersionId).toBeDefined();
        expect(link?.syncedVersionId).toBe(currentVersionId);
        expect(await readTexts()).toEqual([SENT_TEXT, INITIAL_TEXT]);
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
