import { Fragment } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { PrintedWordingDateLine } from "@stll/decision-reader/printed-wording-date";
import {
  lacksCitedPart,
  printedWordingDates,
} from "@stll/decision-reader/printed-wording-date.logic";
import {
  useReaderAdapters,
  useReaderMessages,
} from "@stll/decision-reader/reader-adapters";
import type { ProvisionPreviewData } from "@stll/decision-reader/reader-types";
import { ReferencePeek } from "@stll/decision-reader/reference-peek";
import { SourceLinkPolicyProvider } from "@stll/decision-reader/source-link-policy";
import { GapsAroundLines } from "@stll/decision-reader/text-gap-sentence";
import { provisionHeadingAnchor } from "@stll/legal-ast/provision-preview";
import type { StatuteAnchorNesting } from "@stll/legal-ast/statute-anchor-scheme";
import { textWithGapEllipsis } from "@stll/legal-ast/text-gap";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Skeleton } from "@stll/ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";

import { ProvisionVersionBasisLabel } from "@/components/provision-version-basis";
import type { ProvisionGroup } from "@/features/case-law/components/case-viewer/provisions-cited.logic";
import type { ResolvedCitedStatute } from "@/features/case-law/queries/provisions";
import { detached } from "@/lib/detached";
import { provisionAsRead } from "@/lib/statutes/provision-link";
import { provisionPreviewOptions } from "@/lib/statutes/provision-preview";
import { createStatuteLinkTarget } from "@/lib/statutes/statute-route";
import { useLoadedProvisionPreview } from "@/lib/statutes/use-loaded-provision-preview";
import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";

type ProvisionDocument = Pick<
  ResolvedCitedStatute,
  | "claimCutoff"
  | "country"
  | "eli"
  | "id"
  | "slug"
  | "versionValidFrom"
  | "versionValidTo"
  | "windowDispositionBasis"
> & {
  /** The day the reference is read for, which the consolidation covers. */
  day: string;
};

type ProvisionReferenceChipProps = {
  target:
    | { type: "hosted"; document: ProvisionDocument | null }
    | { type: "external"; href: string };
  label: string;
  /** What the cited anchor is cut on to find its provision's heading. */
  anchorNesting: StatuteAnchorNesting;
  provision: ProvisionGroup;
  /** The cited work's title and jurisdiction, as the side panel names them. */
  statuteTitle: string;
  jurisdiction: string;
  versionMarker: "group" | "exception";
};

type ProvisionReferenceBodyProps = {
  document: ProvisionDocument | null;
  anchorNesting: StatuteAnchorNesting;
  /** The cited provision as the decision names it. */
  label: string;
  provision: ProvisionGroup;
};

/** A preview names no address of its act's own publisher. */
const NO_STATUTE_URLS: readonly string[] = [];

const referencePreviewKey = ({
  anchorNesting,
  document,
  provision,
}: Pick<
  ProvisionReferenceBodyProps,
  "anchorNesting" | "document" | "provision"
>) => ({
  anchor: provisionHeadingAnchor(provision.anchor, anchorNesting),
  citedAnchor: provision.anchor,
  day: document?.day ?? "",
  documentId: document?.id ?? "",
});

/** The preview's text, each wording under its date where none is settled. */
const previewText = (
  wording: ProvisionPreviewData,
  document: ProvisionDocument,
): ReactNode => {
  const dates = printedWordingDates(wording, legislationWindowEnd(document));
  return dates.size === 0
    ? wording.blocks
        .map(({ gaps = [], text }) => textWithGapEllipsis({ gaps, text }))
        .join("\n\n")
    : wording.blocks.map(({ gaps = [], id, text }) => (
        <Fragment key={id}>
          <PrintedWordingDateLine date={dates.get(id)} />
          {`${textWithGapEllipsis({ gaps, text })}\n\n`}
        </Fragment>
      ));
};

/**
 * What the peek shows about the cited provision: the version it was read
 * against, its wording and the decision's sentences citing it. Mounted only
 * while the peek is open, so the wording is read only then.
 */
const ProvisionReferenceBody = ({
  document,
  anchorNesting,
  label,
  provision,
}: ProvisionReferenceBodyProps) => {
  const t = useTranslations();
  const {
    data: wording,
    isError,
    isPending,
    refetch,
  } = useQuery({
    ...provisionPreviewOptions(
      referencePreviewKey({ anchorNesting, document, provision }),
    ),
    enabled: document !== null,
  });
  const messages = useReaderMessages();

  return (
    <>
      <ProvisionVersionBasisLabel basis={provision.versionBasis} />
      {document !== null && isPending && <Skeleton className="h-12 w-full" />}
      {isError && (
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground text-xs">
            {t("errors.actionFailed")}
          </span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              detached(refetch(), "case-law.provision-preview-retry")
            }
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {document !== null && wording !== undefined && wording !== null && (
        <>
          {/* The page's publisher is the decision's, not the statute's. */}
          <SourceLinkPolicyProvider urls={NO_STATUTE_URLS}>
            <GapsAroundLines gaps={wording.otherGaps} />
          </SourceLinkPolicyProvider>
          <TruncatedText
            className="text-xs leading-relaxed"
            lang={wording.language}
            lines={6}
            render={<BidiText as="span" />}
          >
            {previewText(wording, document)}
          </TruncatedText>
        </>
      )}
      {wording !== undefined && wording !== null && lacksCitedPart(wording) && (
        <span className="text-muted-foreground text-xs">
          {messages.provisionPartTextUnavailable(label)}
        </span>
      )}
      <span className="text-muted-foreground text-2xs">
        {t("caseLaw.viewer.citedDecisionPassage")}
      </span>
      {provision.occurrences.map(({ sentenceText, spanStart }) => (
        <BidiText as="span" className="text-xs leading-relaxed" key={spanStart}>
          {sentenceText}
        </BidiText>
      ))}
    </>
  );
};

/** A compact reference; wording is read only while its peek is open. */
export const ProvisionReferenceChip = ({
  target,
  label,
  anchorNesting,
  provision,
  statuteTitle,
  jurisdiction,
  versionMarker,
}: ProvisionReferenceChipProps) => {
  const document = target.type === "hosted" ? target.document : null;
  const t = useTranslations();
  const { validityRange } = useStatuteWindowFormat();
  const { openProvision } = useReaderAdapters();
  const count = provision.occurrences.length;
  // Read by the peek's body; the link beside it only follows what it shows.
  const preview = useLoadedProvisionPreview(
    referencePreviewKey({ anchorNesting, document, provision }),
  );
  const anchorId = provisionHeadingAnchor(provision.anchor, anchorNesting);

  return (
    <ReferencePeek
      body={
        <ProvisionReferenceBody
          anchorNesting={anchorNesting}
          document={document}
          label={label}
          provision={provision}
        />
      }
      header={{
        primary: label,
        meta:
          document === null
            ? []
            : [
                {
                  part: "date",
                  text: validityRange({
                    validFrom: document.versionValidFrom,
                    end: legislationWindowEnd(document),
                  }),
                },
              ],
      }}
      target={{
        kind: "provision",
        actions: {
          openInSidePanel:
            document === null
              ? null
              : () =>
                  openProvision({
                    anchorId,
                    wording: { type: "on_day", day: document.day },
                    documentId: document.id,
                    eli: document.eli,
                    highlightAnchorId: provision.anchor,
                    jurisdiction,
                    provisionLabel: label,
                    statuteTitle,
                    versionCount: 1,
                    versionValidFrom: document.versionValidFrom,
                  }),
          openInStella:
            document === null ? null : (
              <Link
                {...provisionAsRead({
                  anchorId,
                  citedAnchorId: provision.anchor,
                  day: document.day,
                  preview,
                })}
                {...createStatuteLinkTarget({
                  country: document.country,
                  documentId: document.id,
                  eli: document.eli,
                  slug: document.slug,
                  versionValidFrom: document.versionValidFrom,
                })}
              />
            ),
          openOriginal: target.type === "external" ? target.href : null,
        },
      }}
      trigger={{
        type: "button",
        element: (
          <Button
            className="h-auto max-w-full min-w-0 flex-wrap justify-start text-start"
            size="xs"
            variant="secondary"
          />
        ),
      }}
    >
      <BidiText as="span" className="text-xs">
        {label}
      </BidiText>
      {versionMarker === "exception" && (
        <Tooltip>
          <TooltipTrigger render={<span data-version-basis="exception" />}>
            <ProvisionVersionBasisLabel
              basis={provision.versionBasis}
              compact
            />
          </TooltipTrigger>
          <TooltipPopup>
            <ProvisionVersionBasisLabel basis={provision.versionBasis} />
          </TooltipPopup>
        </Tooltip>
      )}
      {count > 1 && (
        <span className="text-muted-foreground text-2xs tabular-nums">
          <span aria-hidden="true">
            {t("caseLaw.viewer.provisionMentions", { count })}
          </span>
          <span className="sr-only">
            {t("caseLaw.viewer.provisionMentionsLabel", { count })}
          </span>
        </span>
      )}
    </ReferencePeek>
  );
};
