import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { UnusualFileProperty } from "@/components/inspector/unusual-file-properties.logic";
import { useFormatter } from "@/i18n/formatting-context";

type UnusualFilePropertiesProps = {
  /** Opens the part of the tab that says more. */
  onOpen: (property: UnusualFileProperty) => void;
  unusual: readonly UnusualFileProperty[];
};

/**
 * What is out of the ordinary about the file, said before anything else in the
 * tab. A file with nothing unusual shows nothing here, so the block keeps its
 * meaning.
 */
export const UnusualFileProperties = ({
  onOpen,
  unusual,
}: UnusualFilePropertiesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  if (unusual.length === 0) {
    return null;
  }

  const textOf = (property: UnusualFileProperty): string => {
    switch (property.type) {
      case "hidden-text": {
        const [page, ...others] = property.pages;
        return page === undefined || others.length > 0
          ? t(
              "inspector.metadata.documentProperties.unusual.hiddenTextOnPages",
              { count: property.pages.length },
            )
          : t(
              "inspector.metadata.documentProperties.unusual.hiddenTextOnPage",
              { page: format.number(page) },
            );
      }
      case "other-title":
        return t("inspector.metadata.documentProperties.unusual.otherTitle", {
          title: property.title,
        });
      case "comment":
        return t("inspector.metadata.documentProperties.unusual.comment", {
          comment: property.comment,
        });
      case "saved-in-future":
        return t("inspector.metadata.documentProperties.unusual.savedInFuture");
      case "saved-before-created":
        return t(
          "inspector.metadata.documentProperties.unusual.savedBeforeCreated",
        );
      default:
        property satisfies never;
        return panic("Unhandled unusual file property");
    }
  };

  return (
    <section className="border-b py-3">
      <Heading className="mx-4 mb-1.5" level={3} variant="label">
        {t("inspector.metadata.documentProperties.unusual.heading")}
      </Heading>
      <ul className="flex flex-col px-2">
        {unusual.map((property) => (
          <li key={property.type}>
            <Button
              className="flex w-full"
              onClick={() => onOpen(property)}
              variant="plain"
            >
              <span className="hover:bg-accent flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-start text-sm leading-5">
                <span
                  aria-hidden="true"
                  className="bg-warning mt-[0.4375rem] size-1.5 shrink-0 rounded-full"
                />
                <TruncatedText className="min-w-0 flex-1" lines={2}>
                  {textOf(property)}
                </TruncatedText>
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
};
