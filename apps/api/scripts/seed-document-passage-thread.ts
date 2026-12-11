import { panic } from "better-result";

import { toChatSourceCitationHref } from "@stll/api-contract";
import { locateDocumentPassage } from "@stll/legal-ast/passage-locate";
import type { MarketingLocale } from "@stll/playwright-tools/marketing-locales";

import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { RECAP_PROMPT_VERSION } from "@/api/handlers/chat/thread-recap";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";

import { SEED_CONTENT_BY_LOCALE } from "./seed-content/locales";
import { seedId } from "./seed-utils";

// A finished answer in the acquisition matter that quotes the expert
// valuation report: its link opens the report's PDF at the quoted passage.
// The quote is a passage of the seeded report, located the way the chat's
// stamp verifies a quote, and spelled only in characters the seed's PDF
// font encodes, so the viewer's text layer holds it word for word.

export const DOCUMENT_PASSAGE_MATTER_LABEL = "ws-akvizice-energo";

type DocumentPassageCopy = {
  fileName: string;
  quote: string;
  threadTitle: string;
  question: string;
  answer: (link: (label: string) => string) => string;
  recap: string;
};

const COPY = {
  en: {
    fileName: "Expert_Valuation_Report.pdf",
    quote:
      "kombinace výnosové metody DCF entity (váha 60 %) a metody tržního porovnání (váha 40 %)",
    threadTitle: "Valuation method",
    question: "Which valuation method did the expert use?",
    answer: (link) =>
      `The expert combined the income-based DCF method, weighted at 60 %, with market comparison at 40 % (${link("valuation method")}).`,
    recap: "You asked which valuation method the expert report uses.",
  },
  cs: {
    fileName: "Znalecky_posudek_oceneni_podilu.pdf",
    quote:
      "kombinace výnosové metody DCF (váha 60 %) a metody tržního porovnání (váha 40 %)",
    threadTitle: "Metoda ocenění",
    question: "Jakou metodu ocenění znalec použil?",
    answer: (link) =>
      `Znalec kombinoval výnosovou metodu DCF s vahou 60 % a metodu tržního porovnání s vahou 40 % (${link("metoda ocenění")}).`,
    recap: "Ptali jste se, jakou metodu ocenění znalecký posudek použil.",
  },
  sk: {
    fileName: "Znalecky_posudok_ocenenie_podielu.pdf",
    quote:
      "kombinácia výnosovej metódy DCF (váha 70 %) a porovnávacej metódy (váha 30 %)",
    threadTitle: "Metóda ocenenia",
    question: "Akú metódu ocenenia znalec použil?",
    answer: (link) =>
      `Znalec skombinoval výnosovú metódu DCF s váhou 70 % a porovnávaciu metódu s váhou 30 % (${link("metóda ocenenia")}).`,
    recap: "Pýtali ste sa, akú metódu ocenenia znalecký posudok použil.",
  },
} as const satisfies Record<MarketingLocale, DocumentPassageCopy>;

const MESSAGE_OFFSET_MS = 35_000;
const RECAP_OFFSET_MS = 86_400_000;

type BuildDocumentPassageThreadInput = {
  createdAt: Date;
  locale: MarketingLocale;
  organizationId: SafeId<"organization">;
  userId: string;
  workspaceId: SafeId<"workspace">;
};

export const buildDocumentPassageThread = ({
  createdAt,
  locale,
  organizationId,
  userId,
  workspaceId,
}: BuildDocumentPassageThreadInput) => {
  const copy = COPY[locale];
  const content = SEED_CONTENT_BY_LOCALE[locale];
  const documentIndex = content.matterDocuments[
    DOCUMENT_PASSAGE_MATTER_LABEL
  ].indexOf(copy.fileName);
  if (documentIndex === -1) {
    return panic(`${copy.fileName} is not a seeded acquisition document`);
  }
  const text =
    content.documentTexts[copy.fileName] ??
    panic(`${copy.fileName} has no seeded text`);
  if (locateDocumentPassage(text, copy.quote) === null) {
    return panic(`${copy.fileName} does not contain the seeded quote`);
  }
  // The ids `seedDocumentsForWorkspace` gives the matter's n-th document.
  const href = toChatSourceCitationHref({
    type: "pdf-passage",
    workspaceId,
    entityId: seedId<"entity">(
      `${DOCUMENT_PASSAGE_MATTER_LABEL}-doc-${documentIndex + 1}`,
    ),
    entityVersionId: seedId<"entityVersion">(
      `${DOCUMENT_PASSAGE_MATTER_LABEL}-doc-${documentIndex + 1}-v`,
    ),
    fieldId: seedId<"field">(
      `${DOCUMENT_PASSAGE_MATTER_LABEL}-field-file-${documentIndex}`,
    ),
    text: copy.quote,
  });
  const threadId = seedId<"chatThread">("document-passage-thread");
  const messages: { role: ChatMessage["role"]; content: string }[] = [
    { role: "user", content: copy.question },
    {
      role: "assistant",
      content: copy.answer((label) => `[${label}](${href})`),
    },
  ];
  const rows = messages.map((message, index) => {
    const id = seedId<"chatMessage">(`document-passage-message-${index + 1}`);
    return {
      id,
      threadId,
      workspaceId,
      userId,
      role: message.role,
      content: chatMessageContentFromMessage(
        toPersistableChatMessage({
          id,
          role: message.role,
          parts: [{ type: "text", content: message.content }],
          ...(message.role === "assistant"
            ? { metadata: { turnOutcome: { type: "completed" } } }
            : {}),
        }),
      ),
      createdAt: new Date(createdAt.getTime() + index * MESSAGE_OFFSET_MS),
    };
  });
  const lastMessage = rows.at(-1) ?? panic("The thread has no messages");

  return {
    thread: {
      id: threadId,
      organizationId,
      userId,
      workspaceId,
      title: copy.threadTitle,
      createdAt,
      updatedAt: lastMessage.createdAt,
      // Pinned so reopening the thread shows a recap without a model call.
      recapText: copy.recap,
      recapMessageId: lastMessage.id,
      recapPromptVersion: RECAP_PROMPT_VERSION,
      recapGeneratedAt: new Date(
        lastMessage.createdAt.getTime() + RECAP_OFFSET_MS,
      ),
    },
    messages: rows,
  };
};
