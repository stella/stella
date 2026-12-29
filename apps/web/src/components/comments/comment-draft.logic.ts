import type { CommentContent } from "@stll/api-contract/comments";

/** How the server answered a comment that was sent. */
export type CommentAnswer = "saved" | "refused";

/**
 * Words not stored yet. `saving`: `sent` is on its way; what the box holds may
 * have moved on since. `answer` tells any box that shows them how it went, and
 * is one per send.
 */
export type CommentDraft =
  | { status: "typing"; content: CommentContent }
  | {
      status: "saving";
      sent: CommentContent;
      content: CommentContent;
      answer: Promise<CommentAnswer>;
    };

export const NO_COMMENT: CommentContent = { body: "", mentions: [] };

/** The same words naming the same people: a typed `@Name` names nobody. */
export const isSameComment = (left: CommentContent, right: CommentContent) =>
  left.body === right.body &&
  left.mentions.length === right.mentions.length &&
  left.mentions.every((mention) =>
    right.mentions.some(
      ({ userId, start, end }) =>
        userId === mention.userId &&
        start === mention.start &&
        end === mention.end,
    ),
  );

/** The draft with other words in it. What is on its way stays on its way. */
export const typedDraft = (
  held: CommentDraft | undefined,
  content: CommentContent,
): CommentDraft =>
  held?.status === "saving"
    ? { status: "saving", sent: held.sent, content, answer: held.answer }
    : { status: "typing", content };

type SendingDraft = Extract<CommentDraft, { status: "saving" }>;

const isWaitingFor = (
  held: CommentDraft,
  sending: SendingDraft,
): held is SendingDraft =>
  held.status === "saving" && held.answer === sending.answer;

/** Whether a box holds nothing to store once `sent` is stored. */
export const holdsNothingNewer = (
  content: CommentContent,
  sent: CommentContent,
) => content.body === "" || isSameComment(content, sent);

/** What is left to store once `saved` is; undefined when nothing is. */
export const unsavedDraft = (
  held: CommentDraft | undefined,
  saved: CommentDraft | undefined,
): CommentDraft | undefined => {
  if (held === saved) {
    return undefined;
  }
  if (held === undefined || saved === undefined) {
    return held;
  }
  if (saved.status === "typing" || !isWaitingFor(held, saved)) {
    return held;
  }
  return holdsNothingNewer(held.content, saved.sent)
    ? undefined
    : { status: "typing", content: held.content };
};

/** The draft after `refused` was not stored: its words can be sent again. */
export const refusedDraft = (
  held: CommentDraft | undefined,
  refused: SendingDraft,
): CommentDraft | undefined => {
  if (held === undefined || !isWaitingFor(held, refused)) {
    return held;
  }
  return held.content.body === ""
    ? undefined
    : { status: "typing", content: held.content };
};
