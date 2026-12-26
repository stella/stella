import { expect, test } from "bun:test";

import type { CommentMentionIntent } from "@/api/db/schema";
import { landedMentions } from "@/api/lib/entities/comments/document-mention-work";
import { withIntents } from "@/api/lib/entities/comments/document-mentions";
import { LIMITS } from "@/api/lib/limits";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

const authorId = mintAuthProviderId<"user">();
const intent = (commentId: number, label = "@Bob"): CommentMentionIntent => ({
  authorId,
  commentId,
  label,
  userId: mintAuthProviderId<"user">(),
});

test("a comment written under the number of an undone one replaces whom that one named", () => {
  const undone = intent(7);
  const other = intent(8);
  const written = intent(7, "@Eva");
  expect(withIntents([undone, other], [written])).toEqual([other, written]);
  expect(withIntents(null, [written])).toEqual([written]);
});

test("a document that holds too many lets the oldest go", () => {
  const held = Array.from(
    { length: LIMITS.documentCommentMentionsMax },
    (_, commentId) => intent(commentId),
  );
  const added = intent(LIMITS.documentCommentMentionsMax);
  expect(withIntents(held, [added])).toEqual([...held.slice(1), added]);
});

test("only a comment the file holds, still naming the person, counts", () => {
  const named = intent(7);
  const stored = new Map([
    [7, { paraId: "5A3B1C2D", text: "Prosím ověřit, @Bob" }],
    [9, { paraId: "5A3B1C2F", text: "Prosím ověřit" }],
  ]);
  expect(landedMentions([named, intent(8), intent(9)], stored)).toEqual([
    { ...named, paraId: "5A3B1C2D" },
  ]);
});
