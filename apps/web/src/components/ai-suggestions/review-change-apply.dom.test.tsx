import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { FolioAIEditApplyMode } from "@stll/folio-react";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";

import type { DocxEditorRef } from "../docx/app-docx-editor";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { createEmptyDocument } = await import("@stll/folio-react");
const { createDocx, extractDocxText, parseDocx } =
  await import("@stll/folio-core/server");
const { DocxEditor } = await import("../docx/app-docx-editor");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const englishMessages = await loadLocaleMessages("en");

afterEach(() => {
  cleanup();
  releaseUserStorage();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const { applyReviewChange, undoAcceptedMembers } =
  await import("./review-change-apply.logic");

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  test(`grouped ${mode} review edits and undo survive DOCX export with intervening text intact`, async () => {
    const original = [
      "Pay in 30 days.",
      "Preserve this clause.",
      "Give notice by mail.",
    ] satisfies [string, string, string];
    const seed = createEmptyDocument({ initialText: original[0] });
    for (const initialText of original.slice(1)) {
      seed.package.document.content.push(
        ...createEmptyDocument({ initialText }).package.document.content,
      );
    }
    const document = await parseDocx(await createDocx(seed));
    const editorRef = React.createRef<DocxEditorRef>();
    const editor = () => editorRef.current ?? panic("Missing editor");
    render(
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <DocxEditor
          accessibleName="Review view"
          document={document}
          ref={editorRef}
          showOutline={false}
          showToolbar={false}
        />
      </IntlProvider>,
    );
    await waitFor(() => expect(editorRef.current).not.toBeNull());
    await act(async () => {
      editor().ensureEditorView({ focus: false });
    });
    await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
    const snapshot =
      editor().createAIEditSnapshot() ?? panic("Missing snapshot");
    const [payment, , notice] = snapshot.blocks;
    if (!payment || !notice) {
      panic("Missing clauses");
    }
    const finding = {
      applyMode: null,
      area: "Payment",
      blockId: payment.id,
      id: "finding",
      origin: "review",
      pendingOperation: null,
      proposalBatchId: "batch",
      revisionIds: null,
      severity: "medium",
      snapshot,
      status: "applying",
      summary: "Update payment and notice",
      type: "replaceInBlock",
      undoHandle: null,
      preview: {
        type: "replaceInBlock",
        before: original[0],
        after: "Pay in 45 days.",
        contextBefore: "",
        contextAfter: "",
      },
      reviewBatch: [
        {
          type: "replaceInBlock",
          id: "payment",
          blockId: payment.id,
          find: original[0],
          replace: "Pay in 45 days.",
        },
        {
          type: "replaceInBlock",
          id: "notice",
          blockId: notice.id,
          find: original[2],
          replace: "Give notice by email.",
        },
      ],
    } as const satisfies ReviewSuggestion;
    const readSavedParagraphs = async () => {
      const bytes =
        (await act(async () => editor().save())) ?? panic("Missing export");
      return (await extractDocxText(bytes)).paragraphs.map(({ text }) => text);
    };
    const [{ outcome }] = await act(async () =>
      applyReviewChange({
        editor: editor(),
        members: [finding],
        isStanding: false,
        mode,
        author: "Reviewer",
      }),
    );
    expect(outcome).toMatchObject({ status: "accepted" });
    expect(await readSavedParagraphs()).toEqual([
      "Pay in 45 days.",
      original[1],
      "Give notice by email.",
    ]);
    expect(
      await act(async () => undoAcceptedMembers(editor(), [outcome])),
    ).toBe(true);
    expect(await readSavedParagraphs()).toEqual(original);
  });
}
