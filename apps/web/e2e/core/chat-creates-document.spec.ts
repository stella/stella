import { panic } from "better-result";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/node";

import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  E2E_API_ORIGIN,
} from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type FilesystemTree = ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">;

test(
  "chat creates a document in the chosen matter once even when approved twice",
  { tag: CORE_WORKFLOW.chatCreatesDocument },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "northwind-nda");

    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible(ready);
    await composer.fill(`${MOCK_CHAT_PROMPT.createDocument}: a mutual NDA.`);
    await page.getByRole("button", { name: "Send message" }).click(ready);
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);

    const transcript = page.getByRole("log");
    await expect(
      transcript.getByText("Choose a matter to save this document into."),
    ).toBeVisible(ready);

    const matterChoice = transcript.getByRole("button", { name: matter.name });
    await expect(matterChoice).toBeVisible(ready);
    await matterChoice.click(ready);
    await expect(matterChoice).toHaveAttribute("aria-pressed", "true");

    let uploadRequests = 0;
    const uploadPath = `/v1/entities/${matter.id}/upload-generated-document`;
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        new URL(req.url()).pathname.replace(/\/$/u, "") === uploadPath
      ) {
        uploadRequests += 1;
      }
    });

    const createButton = transcript.getByRole("button", {
      name: "Create document",
      exact: true,
    });
    await expect(createButton).toBeEnabled(ready);
    // Approving twice rapidly must save exactly one file in the matter.
    await createButton.dblclick(ready);

    await expect(
      transcript.getByText("Document created", { exact: true }),
    ).toBeVisible(ready);
    expect(uploadRequests, "approving twice must send only one upload").toBe(1);

    const tree = await apiPost<FilesystemTree>(
      request,
      `/entities/${matter.id}/filesystem-tree`,
      {},
    );
    expect(tree.items).toHaveLength(1);
    const created =
      tree.items.at(0) ??
      panic("The created document is missing from the matter");
    expect(created.name).toBe("Mutual NDA.docx");

    const entity = await readEntity(request, matter.id, created.entityId);
    const fileField =
      findFileFieldForProperty(entity, matter.filePropertyId) ??
      panic("The created document has no stored DOCX field");
    const bytes = await apiDownloadFileField(request, matter.id, fileField.id);
    const text = plainDocumentText(await readDocumentXml(bytes));
    expect(text).toContain("MUTUAL NON-DISCLOSURE AGREEMENT");
    expect(text).toContain(
      "Confidential Information means any information disclosed",
    );
    expect(text).not.toMatch(/@(?:doc|title|clause)\b/u);

    // A browser that lost the answer sends the same draft again.
    const threadId =
      new URL(page.url()).pathname.split("/").at(-1) ??
      panic("The chat has no address");
    const { messages } = await apiGet<
      ApiOk<"v1/chat/threads/:threadId/messages", "get">
    >(request, `/chat/threads/${threadId}/messages`);
    const [draft] = messages.flatMap(({ id, parts }) =>
      parts.flatMap((part) =>
        part.type === "tool-call" && part.name === "create-document"
          ? [{ messageId: id, toolCallId: part.id }]
          : [],
      ),
    );
    if (draft === undefined) {
      return panic("The conversation holds no drafted document");
    }
    const repeated = await request.post(`${E2E_API_ORIGIN}${uploadPath}`, {
      multipart: {
        ...draft,
        threadId,
        propertyId: matter.filePropertyId,
        name: "Mutual NDA.docx",
        contentSha256Hex: sha256Hex(bytes),
        file: {
          name: "Mutual NDA.docx",
          mimeType: DOCX_MIME_TYPE,
          buffer: bytes,
        },
      },
    });
    expect(
      { status: repeated.status(), answer: await repeated.json() },
      "a save sent again answers with the stored document",
    ).toMatchObject({ status: 200, answer: { entityId: created.entityId } });
    const afterRepeat = await apiPost<FilesystemTree>(
      request,
      `/entities/${matter.id}/filesystem-tree`,
      {},
    );
    expect(afterRepeat.items.map(({ entityId }) => entityId)).toEqual([
      created.entityId,
    ]);

    await page.reload({ waitUntil: "commit" });
    await expect(transcript.getByText("Mutual NDA.docx")).toBeVisible(ready);
    await expect(
      transcript.getByText("Choose a matter to save this document into."),
    ).toHaveCount(0);
  },
);
