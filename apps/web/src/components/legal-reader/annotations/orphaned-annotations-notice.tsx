import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import { PermanentMarkDeleteButton } from "@/components/legal-reader/annotations/permanent-mark-delete-button";
import type { OrphanedReaderAnnotation } from "@/components/legal-reader/annotations/reader-annotation-placement.logic";

/**
 * Whether the reader can bring a removed mark back. Where it cannot, removing
 * a comment asks first and a failure is shown here.
 */
type MarkRemoval =
  | { type: "undoable"; run: (id: string) => void }
  | { type: "permanent"; run: (id: string) => Promise<unknown> };

type RemoveMarkButtonProps = {
  annotation: OrphanedReaderAnnotation["annotation"];
  removal: MarkRemoval;
};

const RemoveMarkButton = ({ annotation, removal }: RemoveMarkButtonProps) => {
  const t = useTranslations();
  switch (removal.type) {
    case "undoable":
      return (
        <Button
          className="shrink-0"
          onClick={() => removal.run(annotation.id)}
          size="sm"
          variant="outline"
        >
          {t("common.remove")}
        </Button>
      );
    case "permanent":
      return (
        <PermanentMarkDeleteButton
          className="shrink-0"
          mark={annotation}
          onDelete={removal.run}
          size="sm"
          variant="outline"
        >
          {t("common.remove")}
        </PermanentMarkDeleteButton>
      );
    default:
      removal satisfies never;
      return panic("Unhandled mark removal");
  }
};

/**
 * The marks the document's current text has no place for: its text was
 * updated since they were made, and their words are gone or repeated with
 * nothing to tell the places apart. They are listed with their words rather
 * than drawn anywhere, so a mark never sits on text it was not made on, and
 * the reader can remove their own. Renders nothing while every mark is
 * placed.
 */
export const OrphanedAnnotationsNotice = ({
  className,
  orphaned,
  removal,
}: {
  className?: string | undefined;
  orphaned: readonly OrphanedReaderAnnotation[];
  removal: MarkRemoval;
}) => {
  const t = useTranslations();

  if (orphaned.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "bg-muted text-muted-foreground border-b px-4 py-2 text-xs",
        className,
      )}
    >
      <Accordion>
        <AccordionItem value="orphaned">
          <AccordionTrigger size="compact">
            {t("legalReader.annotations.orphaned.summary", {
              count: orphaned.length,
            })}
          </AccordionTrigger>
          <AccordionPanel size="compact">
            <p className="py-1">
              {t("legalReader.annotations.orphaned.description")}
            </p>
            <ul className="space-y-2 py-1">
              {orphaned.map(({ annotation }) => (
                <li className="flex items-start gap-3" key={annotation.id}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <blockquote
                      className="text-foreground border-s-2 ps-2 wrap-break-word"
                      dir="auto"
                    >
                      {annotation.quote}
                    </blockquote>
                    {annotation.body !== null && (
                      <UserText as="p" className="wrap-break-word">
                        {annotation.body}
                      </UserText>
                    )}
                    {!annotation.mine && (
                      <UserText as="p">{annotation.authorName}</UserText>
                    )}
                  </div>
                  {annotation.mine && (
                    <RemoveMarkButton
                      annotation={annotation}
                      removal={removal}
                    />
                  )}
                </li>
              ))}
            </ul>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </div>
  );
};
