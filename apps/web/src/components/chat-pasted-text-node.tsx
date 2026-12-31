import { useState } from "react";

import { NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";
import { cn } from "@stll/ui/utils";

import {
  isPastedTextSource,
  PASTED_TEXT_CHIP,
} from "@/components/chat-pasted-text";
import type { PastedTextAttrs } from "@/components/chat-pasted-text-extension";
import {
  ChatAttachmentChip,
  ChatCommandChip,
} from "@/components/chat/chat-draft-attachment-chips";
import {
  CHIP_PILL_MAX_WIDTH_CLASS,
  CHIP_SKILL_MAX_WIDTH_CLASS,
} from "@/components/chip-scale";
import { ReferenceChip } from "@/components/references/reference-chip";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readPastedTextAttrs = (value: unknown): PastedTextAttrs => {
  if (!isRecord(value)) {
    return { text: "", label: "", source: "paste" };
  }

  const text = value["text"];
  const label = value["label"];
  const source = value["source"];

  return {
    text: typeof text === "string" ? text : "",
    label: typeof label === "string" ? label : "",
    source: isPastedTextSource(source) ? source : "paste",
  };
};

export const ChatPastedTextNode = (props: NodeViewProps) => {
  const t = useTranslations();
  const attrs = readPastedTextAttrs(props.node.attrs);

  // Local-state-only edits keep the textarea responsive on large
  // pastes; we commit back to the node attrs on blur (which fires
  // when the popover closes), so each keystroke doesn't dispatch a
  // ProseMirror transaction + draft re-sync.
  const [draftText, setDraftText] = useState(attrs.text);
  // Reset the editable draft when the node attr changes upstream (undo/redo,
  // external edits) using React's adjust-state-during-render pattern instead of
  // a reset effect: track the last attr value and re-seed the draft when it
  // diverges. Local textarea edits keep attrs.text === lastAttrText until blur
  // commits, so in-progress edits are preserved.
  const [lastAttrText, setLastAttrText] = useState(attrs.text);
  if (attrs.text !== lastAttrText) {
    setLastAttrText(attrs.text);
    setDraftText(attrs.text);
  }
  const commitDraft = () => {
    if (draftText !== attrs.text) {
      props.updateAttributes({ text: draftText });
    }
  };

  const chip = PASTED_TEXT_CHIP[attrs.source];
  const fallbackLabel =
    chip === "reference"
      ? t("chat.pastedText.fromPromptFallback")
      : t("chat.pastedText.fromClipboard", {
          count: attrs.text.length,
        });
  const chipLabel = attrs.label.length > 0 ? attrs.label : fallbackLabel;

  // Reserved slash commands such as `/new` are action triggers, not
  // editable content, so they render as a static chip without the expand/edit
  // popover the other sources use.
  if (chip === "command") {
    return (
      <NodeViewWrapper className="inline" data-source={attrs.source}>
        <span className="select-none" contentEditable={false}>
          <ChatCommandChip label={chipLabel} size="text" />
        </span>
      </NodeViewWrapper>
    );
  }

  if (chip === "attachment") {
    return (
      <NodeViewWrapper
        className="inline"
        contentEditable={false}
        data-source={attrs.source}
      >
        <ChatAttachmentChip
          behavior={{
            type: "draft",
            onRemove: () => {
              props.deleteNode();
              props.editor.commands.focus();
            },
            onExpand: () => {
              const position = props.getPos();
              if (position === undefined) {
                return;
              }
              props.editor
                .chain()
                .focus()
                .insertContentAt(
                  { from: position, to: position + props.node.nodeSize },
                  { type: "text", text: attrs.text },
                  { applyInputRules: false, applyPasteRules: false },
                )
                .run();
            },
          }}
          item={{
            type: "pasted_text",
            id: "inline-pasted-text",
            text: attrs.text,
          }}
          size="text"
        />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper className="inline" data-source={attrs.source}>
      <Popover>
        <PopoverTrigger
          aria-label={t("chat.pastedText.expand")}
          className={cn(
            "inline-flex cursor-pointer align-baseline select-none",
            // The button is as wide as its chip, so the line's cap sits on it.
            // On the chip, the cap would be a share of the chip's own width
            // and cut every name, however short.
            attrs.source === "skill"
              ? CHIP_SKILL_MAX_WIDTH_CLASS.field
              : CHIP_PILL_MAX_WIDTH_CLASS.text,
            "[&>[data-chip-kind=reference]]:max-w-full",
          )}
          contentEditable={false}
          tooltip={chipLabel}
          type="button"
        >
          <ReferenceChip
            interactive={false}
            reference={{
              type: "skill",
              slug: attrs.source === "skill" ? attrs.text : "",
              label: chipLabel,
            }}
            selected={props.selected}
          />
        </PopoverTrigger>

        <PopoverPopup className="w-(--available-width) max-w-md" side="top">
          <div className="flex max-h-72 flex-col gap-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <TruncatedText className="text-muted-foreground">
                {chipLabel}
              </TruncatedText>
              <Button
                aria-label={t("common.remove")}
                className="size-5 p-0"
                onClick={() => props.deleteNode()}
                size="icon-xs"
                variant="ghost"
              >
                <XIcon className="size-3" />
              </Button>
            </div>
            {/* The box is drawn here and the control is `unstyled`: raw
                pasted text reads in small monospace. A fixed-height field
                scrolls a long paste inside itself, with no resize grip, so
                the popover keeps its size. */}
            <div className="bg-muted-subtle focus-within:ring-ring text-2xs rounded-md border font-mono whitespace-pre-wrap focus-within:ring-2">
              <Textarea
                aria-label={t("common.edit")}
                dir={contentDir(draftText)}
                onBlur={commitDraft}
                onChange={(event) => {
                  setDraftText(event.target.value);
                }}
                fieldSizing="fixed"
                rows={8}
                spellCheck={false}
                unstyled
                value={draftText}
              />
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </NodeViewWrapper>
  );
};
