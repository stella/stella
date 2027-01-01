import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import "@stll/decision-reader/reader.css";

import { useFormatter } from "@/i18n/formatting-context";
import { guidanceDocumentOptions } from "@/lib/legal/guidance-queries";

import { GuidanceReaderShell } from "./-guidance-reader.pending";

const routeApi = getRouteApi("/_protected/guidance/$guidanceId");

/** The text's blank-line separated paragraphs, each with where it starts. */
const paragraphsOf = (text: string) => {
  const paragraphs: { offset: number; text: string }[] = [];
  for (const match of text.matchAll(/(?:[^\n]|\n(?!\n))+/gu)) {
    const paragraph = match[0].trim();
    if (paragraph !== "") {
      paragraphs.push({ offset: match.index, text: paragraph });
    }
  }
  return paragraphs;
};

export function GuidanceReaderPage() {
  const format = useFormatter();
  const t = useTranslations();
  const guidanceId = routeApi.useParams({
    select: (params) => params.guidanceId,
  });
  const { data: guidance } = useSuspenseQuery(
    guidanceDocumentOptions(guidanceId),
  );
  const publisherUrl = guidance.publisherUrl;
  const kind = guidance.sourceKind ?? guidance.kind;
  return (
    <GuidanceReaderShell
      title={guidance.title}
      header={
        <>
          {publisherUrl === null ? (
            <bdi className="font-medium">{guidance.issuer.name}</bdi>
          ) : (
            <a
              className="inline-flex w-fit items-center gap-2 font-medium"
              href={sanitizeHref(publisherUrl)}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${t("guidance.openAtPublisher")} · ${guidance.issuer.name}`}
            >
              <bdi>{guidance.issuer.name}</bdi>
              <LeavesAppMark className="size-4 shrink-0" />
            </a>
          )}
          <p className="text-muted-foreground text-sm">
            <bdi>
              {[
                kind.charAt(0).toUpperCase() + kind.slice(1),
                guidance.reference,
              ]
                .filter(Boolean)
                .join(" ")}
            </bdi>
            {guidance.issuedOn !== null && (
              <>
                {" "}
                ·{" "}
                <time dateTime={guidance.issuedOn}>
                  {format.dateTime(new Date(guidance.issuedOn), {
                    dateStyle: "long",
                    timeZone: "UTC",
                  })}
                </time>
              </>
            )}
          </p>
        </>
      }
      body={
        guidance.text === null ? (
          <p className="text-muted-foreground font-sans text-sm">
            {t("guidance.textUnavailable")}
          </p>
        ) : (
          <>
            {paragraphsOf(guidance.text).map((paragraph) => (
              <p
                dir="auto"
                key={paragraph.offset}
                className="whitespace-pre-line"
              >
                {paragraph.text}
              </p>
            ))}
          </>
        )
      }
      footer={
        <>
          <p>
            {t("guidance.source", {
              attribution: guidance.attribution.text,
            })}
          </p>
          {guidance.attribution.conditions.map((condition) => (
            <p key={condition}>{condition}</p>
          ))}
        </>
      }
    />
  );
}
