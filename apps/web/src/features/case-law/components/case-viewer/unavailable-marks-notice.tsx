import { useTranslations } from "use-intl";

import { UserText } from "@stll/ui/bidi-text";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import type { UnavailableReaderAnnotation } from "@/components/legal-reader/annotations/reader-annotations-query";

/**
 * The marks whose words the server could not give just now. A mark is drawn
 * where its words are, so these have no place in the text until the words are
 * back; the notes written on them are shown here meanwhile. Nothing here
 * removes a mark: without its words it could not be put back.
 */
export const UnavailableMarksNotice = ({
  className,
  marks,
}: {
  className?: string | undefined;
  marks: readonly UnavailableReaderAnnotation[];
}) => {
  const t = useTranslations();

  if (marks.length === 0) {
    return null;
  }
  // A comment over several paragraphs keeps its words on one row.
  const comments = marks.filter((mark) => mark.body !== null);

  return (
    <section
      className={cn(
        "bg-muted text-muted-foreground border-b px-4 py-2 text-xs",
        className,
      )}
    >
      <p>{t("legalReader.annotations.wordsUnavailable")}</p>
      {comments.length > 0 && (
        <ScrollArea axis="vertical" className="max-h-40">
          <ul className="space-y-2 py-1">
            {comments.map((mark) => (
              <li key={mark.id}>
                <UserText as="p" className="text-foreground wrap-break-word">
                  {mark.body}
                </UserText>
                {!mark.mine && <UserText as="p">{mark.authorName}</UserText>}
              </li>
            ))}
          </ul>
        </ScrollArea>
      )}
    </section>
  );
};
