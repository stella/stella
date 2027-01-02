import { Fragment, useRef } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  BlockRenderer,
  documentTargets,
  ReaderDocumentTargets,
} from "@stll/decision-reader/document-ast-text";
import { documentLanguageProps } from "@stll/decision-reader/document-language";
import { SourceLinkPolicyProvider } from "@stll/decision-reader/source-link-policy";
import { GapsAroundLines } from "@stll/decision-reader/text-gap-sentence";
import {
  parseDocumentAst,
  resolveDocumentAnchor,
} from "@stll/legal-ast/document-ast";
import { gapsAround, provisionBlocks } from "@stll/legal-ast/provision-preview";
import {
  anchorsRead,
  printedWordings,
} from "@stll/legal-ast/provision-wording";
import type { ProvisionWordingChoice } from "@stll/legal-ast/provision-wording";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { PrintedWordingRange } from "@/features/statutes/components/printed-wording-range";
import { versionAnchors } from "@/features/statutes/provision-reading";
import { statuteOptions } from "@/features/statutes/queries/statutes";
import type { PublicStatute } from "@/features/statutes/queries/statutes";
import { forceReflow } from "@/lib/utils";

// The statute reader carries no in-page find bar, so every block renders
// with an empty highlight set.
const NO_RANGES = {};
const NO_ACTIVE_MATCH = -1;

const READER_STYLE = {
  fontFamily: "var(--reader-body-font)",
  fontSize: "var(--reader-body-size)",
  lineHeight: "var(--reader-body-line-height)",
} as const;

type ProvisionWordingProps = {
  /** The provision's number. */
  anchorId: string;
  /** Which of its wordings is shown. */
  wording: ProvisionWordingChoice;
  documentId: string;
  /** The subdivision to bring into view and flash; the heading by default. */
  highlightAnchorId: string | undefined;
};

/**
 * The stored text and what its links can reach. Handed on as a prop, so
 * the React Compiler keeps it while the card redraws.
 */
const statuteReading = (statute: PublicStatute) => {
  const ast = parseDocumentAst(statute.documentAst);
  return ast === null
    ? null
    : {
        blocks: ast.blocks,
        scheme: statuteAnchorSchemeFor(statute.country),
        targets: documentTargets(ast.blocks),
      };
};

const PrintedProvision = ({
  anchorId,
  highlightAnchorId,
  read,
  statute,
  wording,
}: Omit<ProvisionWordingProps, "documentId"> & {
  read: NonNullable<ReturnType<typeof statuteReading>>;
  statute: PublicStatute;
}) => {
  const t = useTranslations();
  const containerRef = useRef<HTMLElement>(null);
  const applied = versionAnchors({
    blocks: read.blocks,
    version: statute,
    wording,
  });
  const provision = applied(anchorId);
  const shown = printedWordings(provision).flatMap((printed) => {
    const owned = provisionBlocks(read, printed.anchorId);
    return owned === null ? [] : [{ ...printed, blocks: owned }];
  });
  const blocks =
    shown.length === 0 ? null : shown.flatMap((printed) => printed.blocks);
  const target =
    anchorsRead(applied(highlightAnchorId ?? anchorId))
      .map((anchor) => resolveDocumentAnchor(read, anchor))
      .find((block) => block !== null)?.anchorId ?? null;
  const ready = blocks !== null && blocks.length > 0;

  useExternalSyncEffect(() => {
    if (!ready || target === null) {
      return;
    }
    const element = containerRef.current?.querySelector<HTMLElement>(
      `[data-anchor="${CSS.escape(target)}"]`,
    );
    if (!element) {
      return;
    }
    element.scrollIntoView({ behavior: "instant", block: "center" });
    delete element.dataset["highlight"];
    forceReflow(element);
    element.dataset["highlight"] = "";
  }, [ready, target]);

  if (blocks === null) {
    return (
      <p className="text-muted-foreground text-xs">
        {t("statutes.provisionHistoryUnavailable")}
      </p>
    );
  }

  const statuteAnchors = statuteAnchorSchemeFor(statute.country);
  // The wording is unfolded inside another document's reader, so it names its
  // own publisher rather than inheriting the citing decision's.
  return (
    <SourceLinkPolicyProvider urls={[statute.documentUrl, statute.sourceUrl]}>
      <article
        className={cn(
          LEGAL_TEXT_CLASS_NAME,
          "reader-paper reader-statute text-card-foreground text-start",
        )}
        {...documentLanguageProps(statute.language)}
        ref={containerRef}
        style={READER_STYLE}
      >
        <GapsAroundLines gaps={gapsAround(read, blocks)} />
        <ReaderDocumentTargets value={read.targets}>
          {shown.map((printed) => (
            <Fragment key={printed.anchorId}>
              {provision.type === "undetermined" && (
                <PrintedWordingRange
                  end={legislationWindowEnd(statute)}
                  date={printed.wording?.date ?? null}
                  type={printed.wording?.type ?? null}
                />
              )}
              {printed.blocks.map((block) => (
                <BlockRenderer
                  activeMatchIndex={NO_ACTIVE_MATCH}
                  anchorPresentation="embedded"
                  block={block}
                  key={block.id}
                  rangesByPieceId={NO_RANGES}
                  statuteAnchors={statuteAnchors}
                  variant="statute"
                />
              ))}
            </Fragment>
          ))}
        </ReaderDocumentTargets>
      </article>
    </SourceLinkPolicyProvider>
  );
};

/**
 * The provision's own text, as the statute reader prints it, landed on the
 * subdivision the reader came for. The flash is the reader's own
 * `[data-highlight]` animation, so a provision opened from a decision reads
 * the way a jump inside the statute does.
 */
export const ProvisionWording = ({
  documentId,
  ...printed
}: ProvisionWordingProps) => {
  const t = useTranslations();
  const {
    data: statute,
    isError,
    isPending,
  } = useQuery(statuteOptions(documentId));

  if (isPending) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-5/6" />
      </div>
    );
  }

  const read = isError ? null : statuteReading(statute);
  if (isError || read === null) {
    return (
      <p className="text-muted-foreground text-xs">
        {t("statutes.provisionHistoryUnavailable")}
      </p>
    );
  }
  return <PrintedProvision {...printed} read={read} statute={statute} />;
};
