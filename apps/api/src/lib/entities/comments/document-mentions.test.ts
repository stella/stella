import { expect, test } from "bun:test";

import type { CommentMentionIntent } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { landedMentions } from "@/api/lib/entities/comments/document-mention-work";
import { withIntents } from "@/api/lib/entities/comments/document-mentions";
import { LIMITS } from "@/api/lib/limits";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

const authorId = mintAuthProviderId<"user">();
const intent = (
  commentId: number,
  overrides: Partial<CommentMentionIntent> = {},
): CommentMentionIntent => ({
  id: createSafeId<"documentCommentMention">(),
  authorId,
  commentId,
  label: "@Bob",
  userId: mintAuthProviderId<"user">(),
  writtenAs: null,
  ...overrides,
});

test("a comment written under the number of an undone one replaces whom that one named", () => {
  const undone = intent(7);
  const other = intent(8);
  const written = intent(7, { label: "@Eva" });
  expect(withIntents([undone, other], [written])).toEqual([other, written]);
  expect(withIntents(null, [written])).toEqual([written]);
});

test("a colleague's comment of the same number keeps whom it names", () => {
  const theirs = intent(7, { authorId: mintAuthProviderId<"user">() });
  const written = intent(7);
  expect(withIntents([theirs], [written])).toEqual([theirs, written]);
});

test("a document that holds too many lets the oldest go", () => {
  const held = Array.from(
    { length: LIMITS.documentCommentMentionsMax },
    (_, commentId) => intent(commentId),
  );
  const added = intent(LIMITS.documentCommentMentionsMax);
  expect(withIntents(held, [added])).toEqual([...held.slice(1), added]);
});

const comment = (id: number, overrides = {}) => ({
  author: "Eva",
  date: "2026-12-01T09:00:00Z",
  id,
  paraId: `5A3B1C${id}0`,
  text: "Prosím ověřit, @Bob",
  ...overrides,
});
const landed = (
  mentions: CommentMentionIntent[],
  stored: ReturnType<typeof comment>[],
  before: ReturnType<typeof comment>[] = [],
) => landedMentions({ before, mentions, stored }).map(({ id }) => id);

test("only a comment the file holds, still naming the person, counts", () => {
  const named = intent(7);
  expect(
    landed(
      [named, intent(8), intent(9), intent(6)],
      [
        comment(7),
        comment(9, { text: "Prosím ověřit" }),
        comment(6, { text: "Prosím ověřit, @Bobek" }),
      ],
    ),
  ).toEqual([named.id]);
});

test("a comment that was there before the edit names nobody anew, whatever its number or key became", () => {
  const imported = comment(3, { paraId: null });
  expect(landed([intent(7)], [comment(7)], [imported])).toEqual([]);
  expect(
    landed([intent(7)], [comment(7)], [comment(3, { paraId: "5A3B1C70" })]),
  ).toEqual([]);
  const again = intent(7);
  expect(
    landed([again], [comment(7, { date: "2026-12-02T09:00:00Z" })], [imported]),
  ).toEqual([again.id]);
});

test("in a shared edit a person names people only in their own comments", () => {
  const own = intent(7, { writtenAs: "Eva" });
  expect(landed([own, intent(7, { writtenAs: "Adam" })], [comment(7)])).toEqual(
    [own.id],
  );
});
