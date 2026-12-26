import type { CommentContent } from "@stll/api-contract/comments";

export type CommentPerson = {
  userId: string;
  name: string;
  email: string;
  image?: string | null | undefined;
};

/** The people a comment can name, as the app read them for the page. */
export type CommentPeople =
  { type: "people"; people: CommentPerson[] } | { type: "failed" };

/** The app's words the composer shows; folio brings its own for the rest. */
export type CommentPeopleWords = {
  failed: string;
  nobody: string;
  retry: string;
};

/** What is written in the page's composers: a new comment's and a reply's can
 *  be open at once. */
export type CommentDrafts = Map<"comment" | "reply", CommentContent>;
