import type { ReactNode } from "react";

import { Keycaps } from "../shared/Keycaps";

/** Placeholder token for plain-text messages that are shared with native menus
 *  and cannot carry rich-text tags. */
export const KEY_SENTINEL = "\u0000";

/** Extracts the plain text from a `use-intl` rich-text chunk. */
export const chunkText = (chunks: ReactNode): string => {
  if (typeof chunks === "string" || typeof chunks === "number") {
    return String(chunks);
  }
  if (Array.isArray(chunks)) {
    return chunks.map(chunkText).join("");
  }
  return "";
};

/** One keycap inline inside a sentence. */
export const InlineKeycap = ({ label }: { label: string }) => (
  <Keycaps
    caps={[{ id: "key", label }]}
    className="mx-0.5 align-baseline"
    size="sm"
  />
);

/** Replaces `KEY_SENTINEL` in a formatted plain-text string with an inline keycap. */
export const renderKeyPlaceholder = (
  textWithSentinel: string,
  keyLabel: string,
): ReactNode => {
  const splitAt = textWithSentinel.indexOf(KEY_SENTINEL);
  if (splitAt === -1) {
    return textWithSentinel;
  }
  return (
    <>
      {textWithSentinel.slice(0, splitAt)}
      <InlineKeycap label={keyLabel} />
      {textWithSentinel.slice(splitAt + KEY_SENTINEL.length)}
    </>
  );
};
