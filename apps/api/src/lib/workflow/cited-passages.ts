import { panic } from "better-result";

import type { JustificationContent } from "@/api/db/schema";
import { sanitizeForPrompt, untrustedText } from "@/api/lib/prompt-safety";
import type { AnswerShape } from "@/api/lib/workflow/ai-answer-schema";

/**
 * A clause summary leaves the wording to its citations, so a grader has to read
 * them. Any other answer carries its own wording, which may come from a source
 * the citations do not reach.
 */
export const withGradingSource = (
  content: JustificationContent,
  answerShape: AnswerShape,
): JustificationContent =>
  answerShape === "clause-summary"
    ? { ...content, gradeFrom: "cited-passages" }
    : content;

/**
 * The exact wording of every verified block a clause summary cites. Only a
 * verified citation holds text the server looked up; an unverified one is
 * whatever the model typed.
 */
export const verifiedPassageTexts = (
  content: JustificationContent,
): string[] => {
  if (content.gradeFrom !== "cited-passages") {
    return [];
  }
  const texts: string[] = [];
  for (const block of content.blocks) {
    switch (block.kind) {
      case "docx-folio":
        for (const statement of block.statements) {
          for (const citation of statement.citations) {
            if (citation.citationStatus === "verified") {
              texts.push(citation.text);
            }
          }
        }
        break;
      case "pdf-bates":
      case "playbook-verdict":
      case "decision-passage":
        break;
      default:
        block satisfies never;
        panic(`Unhandled block: ${String(block)}`);
    }
  }
  return texts;
};

const passageLabel = (index: number): string => `P${String(index + 1)}`;

type SharedPassages<Item> = {
  /** One entry per distinct passage; its number is its index plus one. */
  unique: string[];
  /** Each input with the labels of its passages, in citation order. */
  labeled: { item: Item; labels: string[] }[];
};

/**
 * One list per grading call, so a block cited by five positions is sent once
 * and the passages of a call can never exceed the document they came from.
 */
export const sharePassages = <Item extends { passages: readonly string[] }>(
  items: readonly Item[],
): SharedPassages<Item> => {
  const labelByText = new Map<string, string>();
  const unique: string[] = [];
  const labeled = items.map((item) => {
    const labels = new Set<string>();
    for (const text of item.passages) {
      if (text.trim().length === 0) {
        continue;
      }
      let label = labelByText.get(text);
      if (label === undefined) {
        label = passageLabel(unique.length);
        unique.push(text);
        labelByText.set(text, label);
      }
      labels.add(label);
    }
    return { item, labels: [...labels] };
  });
  return { unique, labeled };
};

type PassageNamedByArgs = {
  shared: SharedPassages<unknown>;
  /** Index of the item in the list the passages were shared from. */
  itemIndex: number;
  label: string;
};

/** `not-cited`: the label is not one the item lists, so the grader's answer
 *  contradicts what it was shown. */
export type NamedPassage =
  { status: "cited"; text: string } | { status: "not-cited" };

/** The passage a grader's label names, only when that item lists the label:
 *  another item's passage says nothing about this one. */
export const passageNamedBy = ({
  shared: { unique, labeled },
  itemIndex,
  label,
}: PassageNamedByArgs): NamedPassage => {
  const text =
    labeled.at(itemIndex)?.labels.includes(label) === true
      ? unique.find((_, index) => passageLabel(index) === label)
      : undefined;
  return text === undefined
    ? { status: "not-cited" }
    : { status: "cited", text };
};

export const buildPassageListMessage = (unique: readonly string[]): string =>
  [
    "Contract passages, each one exact text from the contract:",
    ...unique.map(
      (text, index) =>
        `${passageLabel(index)}:\n${sanitizeForPrompt(untrustedText(text))}`,
    ),
  ].join("\n");
