import {
  createDocx,
  createEmptyDocument,
  parseDocx,
} from "@stll/folio-core/server";

/** When a comment that gives no date of its own was written. */
export const COMMENT_DATE = "2026-12-01T09:00:00Z";

type WrittenComment = {
  /** `w:id`, which names the comment while the document is open. */
  id: number;
  /** `w14:paraId`, which names it in every saved version. */
  paraId: string;
  text: string;
  author?: string;
  /** `w:date`; null for a comment that has none. */
  date?: string | null;
};

/** A stored document whose one paragraph carries `comments`. */
export const commentedDocx = async (
  comments: readonly WrittenComment[],
  text = "Nájemné činí 24 000 Kč měsíčně.",
): Promise<Uint8Array<ArrayBuffer>> => {
  const plain = await createDocx(createEmptyDocument({ initialText: text }));
  if (comments.length === 0) {
    return new Uint8Array(plain);
  }
  const document = await parseDocx(plain);
  const body = document.package.document;
  const paragraph = body.content.find((block) => block.type === "paragraph");
  if (paragraph?.type === "paragraph") {
    paragraph.content = [
      ...comments.map(({ id }) => ({ type: "commentRangeStart" as const, id })),
      ...paragraph.content,
      ...comments.map(({ id }) => ({ type: "commentRangeEnd" as const, id })),
    ];
  }
  body.comments = comments.map((comment) => ({
    id: comment.id,
    author: comment.author ?? "Eva",
    ...(comment.date === null ? {} : { date: comment.date ?? COMMENT_DATE }),
    content: [
      {
        type: "paragraph",
        paraId: comment.paraId,
        content: [
          { type: "run", content: [{ type: "text", text: comment.text }] },
        ],
      },
    ],
  }));
  return new Uint8Array(await createDocx(document));
};
