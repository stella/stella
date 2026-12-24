import { SKILL_PROPOSAL_COMMENTS_MAX } from "@stll/api-contract/agent-skills";
import type { MarkdownHighlight } from "@stll/markdown-editor";

import {
  splitFrontmatter,
  toEditorMarkdown,
} from "@/components/skill-body-markdown";

import type { SkillCommentRow } from "./skill-history.logic";

type PassageRange = { start: number; end: number };

/** Where a quoted passage stands in a text. Only a single place counts. */
export type PassageMatch =
  ({ type: "once" } & PassageRange) | { type: "none" } | { type: "several" };

const withLineFeeds = (text: string) => text.replaceAll("\r\n", "\n");

/** Expects the text with plain line feeds, as the editor holds it. */
export const findPassage = (text: string, quoted: string): PassageMatch => {
  const passage = withLineFeeds(quoted);
  const start = passage === "" ? -1 : text.indexOf(passage);
  if (start === -1) {
    return { type: "none" };
  }
  return text.includes(passage, start + 1)
    ? { type: "several" }
    : { type: "once", start, end: start + passage.length };
};

/** The offset in the stored text of one counted over its plain line feeds. */
const storedOffset = (stored: string, offset: number) => {
  let position = 0;
  for (let counted = 0; counted < offset; counted += 1) {
    position += stored.startsWith("\r\n", position) ? 2 : 1;
  }
  return position;
};

/**
 * Where a passage selected in the editor stands in the published body, counted
 * as the API counts it: from the start of the stored text, with the
 * frontmatter the editor hides.
 */
export const publishedPassage = (
  publishedBody: string,
  passage: string,
): PassageMatch => {
  const { content, frontmatter } = splitFrontmatter(publishedBody);
  const match = findPassage(content, passage);
  return match.type === "once"
    ? {
        type: "once",
        start: storedOffset(publishedBody, frontmatter.length + match.start),
        end: storedOffset(publishedBody, frontmatter.length + match.end),
      }
    : match;
};

/** Where a note's passage is now. */
type SkillNotePlace = "text" | "changed" | "proposal";

export type SkillNote = SkillCommentRow & { place: SkillNotePlace };

export const isOpenNote = ({ resolvedAt }: Pick<SkillNote, "resolvedAt">) =>
  resolvedAt === null;

/** The notes with their place in the text on screen, open ones first. */
export const placeNotes = (
  comments: readonly SkillCommentRow[],
  shownBody: string,
): SkillNote[] => {
  const shown = toEditorMarkdown(shownBody);
  const placeOf = ({
    anchorText,
    proposalId,
  }: SkillCommentRow): SkillNotePlace => {
    if (proposalId !== null) {
      return "proposal";
    }
    return findPassage(shown, anchorText).type === "once" ? "text" : "changed";
  };
  const notes = comments.map((comment) => ({
    ...comment,
    place: placeOf(comment),
  }));
  return [
    ...notes.filter(isOpenNote),
    ...notes.filter((note) => !isOpenNote(note)),
  ];
};

/**
 * Marks the passages of open notes in whatever the editor holds, and stronger
 * the one being shown or written about.
 */
export const noteHighlights =
  (comments: readonly SkillCommentRow[], active: string | null) =>
  (markdown: string): MarkdownHighlight[] => {
    const passages = new Set(
      comments
        .filter((note) => isOpenNote(note) && note.proposalId === null)
        .map(({ anchorText }) => anchorText),
    );
    if (active !== null) {
      passages.add(active);
    }
    return [...passages].flatMap((passage) => {
      const match = findPassage(markdown, passage);
      return match.type === "once"
        ? [
            {
              end: match.end,
              start: match.start,
              state: passage === active ? "active" : "rest",
            },
          ]
        : [];
    });
  };

type NoteChoice = {
  /** The open notes a proposal can take up: those on the instructions. */
  candidates: readonly SkillNote[];
  chosen: readonly SkillNote[];
  /** More are open than one proposal takes, so the person picks. */
  isPicking: boolean;
};

/** Which notes the next proposal takes up; all of them while they fit. */
export const chooseNotes = (
  notes: readonly SkillNote[],
  picked: ReadonlySet<string> | null,
): NoteChoice => {
  const candidates = notes.filter(
    (note) => isOpenNote(note) && note.proposalId === null,
  );
  const isPicking = candidates.length > SKILL_PROPOSAL_COMMENTS_MAX;
  const isChosen = ({ id }: SkillNote, index: number) =>
    !isPicking ||
    (picked === null ? index < SKILL_PROPOSAL_COMMENTS_MAX : picked.has(id));
  return { candidates, chosen: candidates.filter(isChosen), isPicking };
};
