import { useState } from "react";

import type { JSONContent } from "@tiptap/core";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { useHasMounted, useMountEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { SkillMark } from "@stll/ui/skill-mark";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import { Message, MessageContent } from "@/components/ai-elements/message";
import {
  CHAT_SEND_KEPT,
  ChatEditorProvider,
  useChatEditor,
} from "@/components/chat-editor-provider";
import type { ChatDraftAttachment } from "@/components/chat-editor-provider";
import { ChatInputSurface } from "@/components/chat-input-surface";
import { pastedTextChipContent } from "@/components/chat-pasted-text-extension";
import {
  ChatAttachmentChip,
  ChatDraftAttachmentChips,
} from "@/components/chat/chat-draft-attachment-chips";
import { ThreadContextLine } from "@/components/chat/thread-context-line";
import { InlinePill } from "@/components/inline-pill";
import { ReferenceChip } from "@/components/references/reference-chip";
import type { ChatHistoryItem } from "@/features/chat/queries";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

import { composerReferenceVariants } from "../-visual-metadata";

const LONG_LABEL =
  "Rámcová smlouva o poskytování služeb – revize protistrany (002).docx";
const SCALE_SENTENCE_PREFIX = "Review ";
const SCALE_SENTENCE_SUFFIX = " for section 2";
const SCALE_CHIP_LABEL = "Analyse gyŘĚ";
const SCALE_ROWS = [
  { id: "question", className: "text-xl/8 font-medium" },
  { id: "bubble", className: "text-base/6" },
  { id: "body", className: "text-sm" },
] as const;
const NOOP = () => undefined;

const InlineScaleSamples = ({ dir }: { dir: "ltr" | "rtl" }) => (
  <div className="flex flex-col gap-3" data-scale-dir={dir} dir={dir}>
    {SCALE_ROWS.map((row) => (
      <div className="flex flex-col gap-1" data-scale-row={row.id} key={row.id}>
        <p className={row.className} data-scale-sample="plain">
          {SCALE_SENTENCE_PREFIX}
          {SCALE_CHIP_LABEL}
          {SCALE_SENTENCE_SUFFIX}
        </p>
        <p className={row.className} data-scale-sample="skill">
          {SCALE_SENTENCE_PREFIX}
          <ReferenceChip
            interactive={false}
            reference={{
              type: "skill",
              slug: "statute-analysis",
              label: SCALE_CHIP_LABEL,
            }}
          />
          {SCALE_SENTENCE_SUFFIX}
        </p>
        <p className={row.className} data-scale-sample="plain-pill">
          {SCALE_SENTENCE_PREFIX}
          <InlinePill truncate>{SCALE_CHIP_LABEL}</InlinePill>
          {SCALE_SENTENCE_SUFFIX}
        </p>
        <p className={row.className} data-scale-sample="interactive-pill">
          {SCALE_SENTENCE_PREFIX}
          <InlinePill onActivate={NOOP} truncate>
            {SCALE_CHIP_LABEL}
          </InlinePill>
          {SCALE_SENTENCE_SUFFIX}
        </p>
        <p className={row.className} data-scale-sample="linked-pill">
          {SCALE_SENTENCE_PREFIX}
          <InlinePill href="/law/cz/28-co-91-2025" truncate>
            {SCALE_CHIP_LABEL}
          </InlinePill>
          {SCALE_SENTENCE_SUFFIX}
        </p>
        <p className={row.className} data-scale-sample="pasted">
          {SCALE_SENTENCE_PREFIX}
          <ChatAttachmentChip
            behavior={{
              type: "draft",
              onExpand: NOOP,
              onRemove: NOOP,
            }}
            item={{
              type: "pasted_text",
              id: `${dir}-${row.id}-quote`,
              text: SCALE_CHIP_LABEL,
            }}
            size="text"
          />
          {SCALE_SENTENCE_SUFFIX}
        </p>
      </div>
    ))}
  </div>
);
const SHORT_LABEL = "Plná moc.docx";
const SHORT_SKILL_LABEL = "pravni-vyklad";
const REPLY_SKILL_LABEL = "Navrhnout odpověď";
// 41 characters: as long as a skill's own name gets.
const LONG_SKILL_LABEL = "Posouzení nabídek ve veřejné zakázce 2026";

const skillDoc = (label: string) =>
  ({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: pastedTextChipContent({ source: "skill", label, text: label }),
      },
    ],
  }) satisfies JSONContent;
// An unbreakable run, as a pasted link or file path arrives.
const LONG_TOKEN = `https://example.test/spis/${"0123456789".repeat(8)}`;
const DRAFT_POINTS = Array.from(
  { length: 24 },
  (_, index) =>
    `${index + 1}. Check the counterparty's revised indemnity cap against the signed term sheet.`,
);

// A mention without a matter id reads nothing from the API, so the bench
// renders offline; the chip draws from the node's own attributes.
const mentionParagraph = (
  id: string,
  label: string,
  trailing = " ",
): JSONContent => ({
  type: "paragraph",
  content: [
    {
      type: "mention",
      attrs: {
        id,
        label,
        category: "entity",
        kind: "document",
        mimeType: DOCX_MIME_TYPE,
      },
    },
    { type: "text", text: trailing },
  ],
});

const mentionDoc = (
  id: string,
  label: string,
  trailing = " ",
): JSONContent => ({
  type: "doc",
  content: [mentionParagraph(id, label, trailing)],
});

const DOCS = {
  "pasted-reference-hints": {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          ...pastedTextChipContent({
            source: "skill",
            label: LONG_LABEL,
            text: SHORT_LABEL,
          }),
          ...pastedTextChipContent({
            source: "prompt",
            label: LONG_LABEL,
            text: SHORT_LABEL,
          }),
        ],
      },
    ],
  },
  "short-skill": skillDoc(SHORT_SKILL_LABEL),
  "reply-skill": skillDoc(REPLY_SKILL_LABEL),
  "long-skill": skillDoc(LONG_SKILL_LABEL),
  empty: { type: "doc", content: [{ type: "paragraph" }] },
  "compact-long": mentionDoc(
    "00000000-0000-4000-8000-000000000701",
    LONG_LABEL,
  ),
  "large-long": mentionDoc("00000000-0000-4000-8000-000000000702", LONG_LABEL),
  "compact-short": mentionDoc(
    "00000000-0000-4000-8000-000000000703",
    SHORT_LABEL,
  ),
  "compact-token": mentionDoc(
    "00000000-0000-4000-8000-000000000704",
    LONG_LABEL,
    ` ${LONG_TOKEN}`,
  ),
  // A draft far taller than the composer's text region, so it scrolls there.
  "compact-draft": {
    type: "doc",
    content: [
      mentionParagraph(
        "00000000-0000-4000-8000-000000000705",
        SHORT_LABEL,
        " covers these points:",
      ),
      ...DRAFT_POINTS.map((point) => ({
        type: "paragraph",
        content: [{ type: "text", text: point }],
      })),
    ],
  },
} as const satisfies Record<
  | keyof typeof composerReferenceVariants
  | "empty"
  | "pasted-reference-hints"
  | "short-skill"
  | "reply-skill"
  | "long-skill",
  JSONContent
>;

// Every matter the reader can open and two uploads: an "All matters" chip and
// two file chips, none of which reads from the API.
const HISTORY_CONTEXT = {
  fileCount: 2,
  files: [
    {
      id: "00000000-0000-4000-8000-000000000711",
      kind: "document",
      mimeType: "application/pdf",
      name: "Podklady k nové smlouvě.pdf",
      type: "upload",
    },
    {
      id: "00000000-0000-4000-8000-000000000712",
      kind: "document",
      mimeType: DOCX_MIME_TYPE,
      name: "TS final.docx",
      type: "upload",
    },
  ],
  matterCount: 1,
  matters: [
    {
      color: null,
      id: "00000000-0000-4000-8000-000000000713",
      name: "Rámcová smlouva",
    },
  ],
} satisfies ChatHistoryItem["context"];

// Three pasted passages, each a chip with Expand and Remove; the tray is too
// narrow for them on one row.
const ATTACHMENT_TRAY = ["first", "second", "third"].map((id) => ({
  type: "pasted_text" as const,
  id,
  text: `Excerpt ${id}\n${"A".repeat(40)}`,
})) satisfies ChatDraftAttachment[];

const threadRefFor = (state: string): ChatThreadRef => ({
  scope: "global",
  threadId: toChatThreadId(`visual-composer-reference-${state}`),
});

type DraftComposerProps = {
  state: string;
  variant: "compact" | "large";
};

const DraftComposer = ({ state, variant }: DraftComposerProps) => {
  const controller = useChatEditor({ threadRef: threadRefFor(state) });
  return (
    <ChatInputSurface
      controller={controller}
      // The playground has no thread to choose a model for.
      models={null}
      // The playground sends nowhere, so the draft stays for the next look.
      onSubmit={() => CHAT_SEND_KEPT}
      reservedCommands={{
        hasSentMessages: false,
        hasSentOrQueuedMessages: false,
      }}
      sendGate={OPEN_CHAT_SEND_GATE}
      variant={variant}
    />
  );
};

/** Reference chips in a composer as narrow as a docked chat panel. */
export const ChatComposerReferencePlayground = () => {
  // False until the seeding below has run: the mount effects all finish
  // before the render this latch causes.
  const ready = useHasMounted();
  const [activations, setActivations] = useState(0);
  const [lastChipAction, setLastChipAction] = useState("none");
  // Seed only the bench's threads before mounting the real editors.
  useMountEffect(() => {
    const store = useChatDraftStore.getState();
    for (const [state, doc] of Object.entries(DOCS)) {
      store.setDraft(getChatThreadKey(threadRefFor(state)), {
        attachments: [],
        doc,
        updatedAt: 0,
      });
    }
    return () => {
      for (const state of Object.keys(DOCS)) {
        store.clearDraft(getChatThreadKey(threadRefFor(state)));
      }
    };
  });

  if (!ready) {
    return null;
  }

  return (
    <ChatEditorProvider>
      <div className="flex flex-col gap-6 p-4">
        {Object.entries(composerReferenceVariants).map(([state, variant]) => (
          <section
            className="w-75"
            data-playground-section={`chat-composer-reference:${state}`}
            key={state}
          >
            <Heading className="mb-2" level={2} tone="muted" variant="note">
              {state}
            </Heading>
            <DraftComposer state={state} variant={variant} />
          </section>
        ))}
        <section
          className="w-75"
          data-playground-section="pasted-reference-hints"
        >
          <DraftComposer state="pasted-reference-hints" variant="compact" />
        </section>
        <section
          className="w-75"
          data-playground-section="chat-composer-reference:short-skill"
        >
          <DraftComposer state="short-skill" variant="compact" />
        </section>
        <section
          className="w-full max-w-160"
          data-playground-section="chat-composer-reference:reply-skill"
        >
          <DraftComposer state="reply-skill" variant="compact" />
        </section>
        <section
          className="w-full max-w-160"
          data-playground-section="chat-composer-reference:long-skill"
        >
          <DraftComposer state="long-skill" variant="compact" />
        </section>
        {/* A sent bubble hugs its text, so a message that is only a skill is
            as wide as the skill's name. */}
        <section
          className="w-full max-w-160"
          data-playground-section="sent-skill"
        >
          <Message from="user">
            <MessageContent>
              <p>
                <InlinePill
                  href="/knowledge/skills"
                  labelKind="skill"
                  leadingIcon={<SkillMark icon="cap" size={16} />}
                  truncate
                >
                  {LONG_SKILL_LABEL}
                </InlinePill>
              </p>
            </MessageContent>
          </Message>
        </section>
        <section
          className="w-75"
          data-playground-section="chat-composer-reference:empty"
        >
          <DraftComposer state="empty" variant="compact" />
        </section>
        <section
          className="flex w-75 flex-col items-start gap-2"
          data-playground-section="inline-pill-hints"
        >
          <Button data-testid="hint-start">Start hint navigation</Button>
          <InlinePill
            ariaLabel="Title fallback"
            className="max-w-24"
            size="row"
            title="Full matter name from title"
            truncate
          >
            A matter name longer than its chip
          </InlinePill>
          <InlinePill
            ariaLabel="Rich hint"
            className="max-w-24"
            onActivate={() => setActivations((value) => value + 1)}
            size="row"
            title="Plain fallback"
            tooltip={<strong>Rich matter context</strong>}
            truncate
          >
            Another matter name longer than its chip
          </InlinePill>
          <InlinePill size="row">No hint or activation</InlinePill>
          <Button data-testid="hint-end">End hint navigation</Button>
          <output data-testid="hint-activations">{activations}</output>
        </section>
        {/* A composer's attachment tray, in the frame's own slot, narrower
            than its chips, so they wrap into rows: each chip's title, Expand
            and Remove keep their own
            touch targets, and the output names the last action a tap ran. */}
        <section
          className="flex w-44 flex-col gap-2"
          data-playground-section="attachment-chip-targets"
        >
          <ComposerFrame
            attachments={
              <ChatDraftAttachmentChips
                files={ATTACHMENT_TRAY}
                onExpand={(id) => setLastChipAction(`expand:${id}`)}
                onRemove={(id) => setLastChipAction(`remove:${id}`)}
              />
            }
            empty
            ring="none"
            stature="compact"
            text={<span />}
          />
          <output data-testid="chip-action">{lastChipAction}</output>
        </section>
        {/* A chat history row's context line as wide as on a 390px phone:
            each chip keeps the chip scale's height, and the narrow line
            shrinks the chips, never stacks one over the next. */}
        <section
          className="text-muted-foreground flex w-36 min-w-0 items-center overflow-hidden text-xs whitespace-nowrap"
          data-playground-section="history-context-line"
        >
          <ThreadContextLine
            accessibleMatterCount={1}
            context={HISTORY_CONTEXT}
          />
        </section>
        {/* In-text chips at each message typography size, in LTR and RTL,
            paired with a plain sentence so CI measures font inheritance,
            line-height neutrality, baseline alignment and diacritic clearance. */}
        <section
          className="flex flex-col gap-4"
          data-playground-section="inline-chip-scale"
        >
          <InlineScaleSamples dir="ltr" />
          <InlineScaleSamples dir="rtl" />
        </section>
      </div>
    </ChatEditorProvider>
  );
};
