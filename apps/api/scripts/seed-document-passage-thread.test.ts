import { describe, expect, test } from "bun:test";

import { parseCanonicalChatSourceCitationHref } from "@stll/api-contract";
import { locateDocumentPassage } from "@stll/legal-ast/passage-locate";
import { MARKETING_LOCALES } from "@stll/playwright-tools/marketing-locales";

import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import { RECAP_PROMPT_VERSION } from "@/api/handlers/chat/thread-recap";
import { toSafeId } from "@/api/lib/branded-types";

import { SEED_CONTENT_BY_LOCALE } from "./seed-content/locales";
import {
  buildDocumentPassageThread,
  DOCUMENT_PASSAGE_MATTER_LABEL,
} from "./seed-document-passage-thread";
import { seedId } from "./seed-utils";

const workspaceId = toSafeId<"workspace">(
  "bb8641dc-0667-574c-8e30-152a1fd4b3f5",
);

describe.each(MARKETING_LOCALES)("document passage thread (%s)", (locale) => {
  const build = () =>
    buildDocumentPassageThread({
      createdAt: new Date("2026-07-15T14:10:00.000Z"),
      locale,
      organizationId: toSafeId<"organization">("test-org-stella-dev"),
      userId: "test-user-stella-dev",
      workspaceId,
    });

  test("the answer links a passage of a seeded PDF that holds the quote", () => {
    const { messages, thread } = build();
    const answer = messages.at(-1);
    if (answer === undefined) {
      throw new TypeError("The thread must end with an answer");
    }
    const reloaded = chatMessageFromPersisted({
      id: answer.id,
      role: answer.role,
      content: answer.content,
    });
    const text = reloaded.parts
      .flatMap((part) => (part.type === "text" ? [part.content] : []))
      .join("");
    const href = /\]\((?<href>#stella-source=[^)\s]+)\)/u.exec(text)?.groups?.[
      "href"
    ];
    const target =
      href === undefined ? null : parseCanonicalChatSourceCitationHref(href);
    if (target?.type !== "pdf-passage") {
      throw new TypeError("The answer must link a PDF passage");
    }
    const documents =
      SEED_CONTENT_BY_LOCALE[locale].matterDocuments[
        DOCUMENT_PASSAGE_MATTER_LABEL
      ];
    // The ids `seedDocumentsForWorkspace` gives the matter's n-th document.
    const index = documents.findIndex(
      (_, at) =>
        seedId<"entity">(`${DOCUMENT_PASSAGE_MATTER_LABEL}-doc-${at + 1}`) ===
        target.entityId,
    );
    const fileName = documents.at(index) ?? "";

    expect(fileName.endsWith(".pdf")).toBe(true);
    expect(target.fieldId).toBe(
      seedId<"field">(`${DOCUMENT_PASSAGE_MATTER_LABEL}-field-file-${index}`),
    );
    expect(
      locateDocumentPassage(
        SEED_CONTENT_BY_LOCALE[locale].documentTexts[fileName] ?? "",
        target.text,
      ),
    ).not.toBeNull();
    expect(reloaded.metadata?.turnOutcome).toEqual({ type: "completed" });
    expect(thread.recapMessageId).toBe(answer.id);
    expect(thread.recapPromptVersion).toBe(RECAP_PROMPT_VERSION);
  });
});
