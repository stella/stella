import { useRef } from "react";

import type { Element, Root } from "hast";

import { useExternalSyncEffect } from "@stll/ui/effects";
import { ScrollArea } from "@stll/ui/scroll-area";
import { textMarkClass } from "@stll/ui/text-mark";
import { cn } from "@stll/ui/utils";

import { markdownTextLeaves } from "@/components/chat/markdown-selection.logic";
import { MarkdownPreview } from "@/components/markdown-preview";

import { SKILL_EDITOR_WIDTH_CLASS } from "./skill-page-shape";

// Reuse the sanitized preview's source spans. Markdown punctuation and
// escaped characters need not take up space in the rendered sentence.
const highlightSentence =
  (from: number, to: number) =>
  () =>
  (tree: Root, file: { value: unknown }) => {
    if (typeof file.value !== "string") {
      return;
    }
    const leaves = new Map(
      markdownTextLeaves(file.value).map((leaf) => [leaf.offsets.at(0), leaf]),
    );
    const visit = (node: Element | Root) => {
      if (node.type === "element") {
        const start = node.properties["data-src-start"];
        const leaf = typeof start === "number" ? leaves.get(start) : undefined;
        if (leaf) {
          const a = leaf.offsets.findIndex((offset) => offset >= from);
          const b = leaf.offsets.findIndex((offset) => offset >= to);
          const end = b === -1 ? leaf.text.length : b;
          if (a === -1 || a >= end) {
            return;
          }
          const className = textMarkClass({
            variant: "fill",
            tone: "option-yellow",
          }).split(" ");
          const child = node.children.at(0);
          if (
            node.tagName !== "span" ||
            child?.type !== "text" ||
            child.value !== leaf.text
          ) {
            node.properties.className = className;
            node.properties["dataSkillSentence"] = true;
            return;
          }
          node.children = [
            { type: "text", value: child.value.slice(0, a) },
            {
              type: "element",
              tagName: "mark",
              properties: { className, dataSkillSentence: true },
              children: [{ type: "text", value: child.value.slice(a, end) }],
            },
            { type: "text", value: child.value.slice(end) },
          ];
          return;
        }
      }
      for (const child of node.children) {
        if (child.type === "element") {
          visit(child);
        }
      }
    };
    visit(tree);
  };

export const SkillCitationText = ({
  content,
  offset,
  sentence,
  phone,
}: {
  content: string;
  offset: number;
  sentence: string;
  phone: boolean;
}) => {
  const paper = useRef<HTMLDivElement>(null);
  useExternalSyncEffect(() => {
    const root = paper.current;
    if (!root) {
      return undefined;
    }
    const reveal = () => {
      const marked = root.querySelector("[data-skill-sentence]");
      if (!marked) {
        return;
      }
      const rect = marked.getBoundingClientRect();
      const page = root.getBoundingClientRect();
      if (phone || rect.top < page.top || rect.bottom > page.bottom) {
        root.scrollTop += rect.top - page.top - (phone ? 64 : 24);
      }
    };
    reveal();
    const observer = new MutationObserver(reveal);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [offset, sentence, content, phone]);
  return (
    <ScrollArea axis="vertical" viewportRef={paper} className="min-w-0 flex-1">
      <div className={cn("mx-auto py-10", SKILL_EDITOR_WIDTH_CLASS)}>
        <MarkdownPreview
          key={offset}
          mode="static"
          sourceOffsets
          rehypePlugins={[highlightSentence(offset, offset + sentence.length)]}
          className="text-base leading-relaxed"
        >
          {content}
        </MarkdownPreview>
      </div>
      {phone && <div aria-hidden className="h-full" />}
    </ScrollArea>
  );
};
