import { SOURCE_LICENCES } from "@stll/api-contract/source-attribution";
import type { SourceAttribution } from "@stll/api-contract/source-attribution";
import { BidiText } from "@stll/ui/bidi-text";

import { useReaderMessages } from "./reader-adapters";

export const PublisherCredit = ({
  credit,
  onOpenLicence,
}: {
  credit: SourceAttribution;
  onOpenLicence?: (url: string) => void;
}) => {
  const messages = useReaderMessages();
  const licence =
    credit.licence === null ? null : SOURCE_LICENCES[credit.licence];
  return (
    <div className="wrap-anywhere" data-reader-chrome="">
      <BidiText>{credit.publisher}</BidiText>
      {licence && (
        <>
          {" "}
          <a
            className="hover:text-foreground underline underline-offset-2"
            href={licence.url}
            onClick={
              onOpenLicence &&
              ((event) => {
                event.preventDefault();
                onOpenLicence(licence.url);
              })
            }
            rel="license noopener noreferrer"
            target="_blank"
          >
            <BidiText>{licence.label}</BidiText>
          </a>
        </>
      )}
      {credit.exceptionNote && <div dir="auto">{credit.exceptionNote}</div>}
      {credit.adaptation.type === "adapted" && (
        <div>{messages["caseLaw.reader.searchAdaptation"]}</div>
      )}
    </div>
  );
};
