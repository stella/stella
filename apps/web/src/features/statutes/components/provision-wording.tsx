import { Fragment, useRef } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { BlockRenderer } from "@stll/decision-reader/document-ast-text";
import { SourceLinkPolicyProvider } from "@stll/decision-reader/source-link-policy";
import {
  parseDocumentAst,
  resolveDocumentAnchor,
} from "@stll/legal-ast/document-ast";
import { provisionBlocks } from "@stll/legal-ast/provision-preview";
import { anchorsRead } from "@stll/legal-ast/provision-wording";
import type {
  AnchorOnDay,
  ProvisionWordingChoice,
} from "@stll/legal-ast/provision-wording";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { versionAnchors } from "@/features/statutes/provision-reading";
import { statuteOptions } from "@/features/statutes/queries/statutes";
import { useFormatter } from "@/i18n/formatting-context";
import { formatValidityRange } from "@/lib/statutes/statute-format";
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

type PrintedDate =
  | { type: "stated"; validFrom: string | null; validTo: string | null }
  | { type: "unknown" };

/**
 * The date above a wording, only where the day determines none of them: the
 * reader is shown every one and which days each covers.
 */
const printedDate = (
  provision: AnchorOnDay,
  index: number,
): PrintedDate | null => {
  if (provision.type === "applied") {
    return null;
  }
  const wording = provision.printed[index]?.wording ?? null;
  const date = wording?.date ?? null;
  if (wording === null || date === null) {
    return { type: "unknown" };
  }
  return wording.type === "from"
    ? { type: "stated", validFrom: date, validTo: null }
    : { type: "stated", validFrom: null, validTo: date };
};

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
 * The provision's own text, as the statute reader prints it, landed on the
 * subdivision the reader came for. The flash is the reader's own
 * `[data-highlight]` animation, so a provision opened from a decision reads
 * the way a jump inside the statute does.
 */
export const ProvisionWording = ({
  anchorId,
  documentId,
  highlightAnchorId,
  wording,
}: ProvisionWordingProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const containerRef = useRef<HTMLElement>(null);
  const {
    data: statute,
    isError,
    isPending,
  } = useQuery(statuteOptions(documentId));
  const ast =
    statute === undefined ? null : parseDocumentAst(statute.documentAst);
  const read =
    statute === undefined || ast === null
      ? null
      : {
          blocks: ast.blocks,
          scheme: statuteAnchorSchemeFor(statute.country),
        };
  const applied =
    statute === undefined || read === null
      ? null
      : versionAnchors({ blocks: read.blocks, version: statute, wording });
  const provision = applied === null ? null : applied(anchorId);
  const shown =
    read === null || provision === null
      ? []
      : anchorsRead(provision).flatMap((anchor, index) => {
          const owned = provisionBlocks(read, anchor);
          return owned === null
            ? []
            : [{ anchor, blocks: owned, date: printedDate(provision, index) }];
        });
  const blocks =
    shown.length === 0 ? null : shown.flatMap((printed) => printed.blocks);
  const target =
    read === null || applied === null
      ? null
      : (anchorsRead(applied(highlightAnchorId ?? anchorId))
          .map((anchor) => resolveDocumentAnchor(read, anchor))
          .find((block) => block !== null)?.anchorId ?? null);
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

  if (isPending) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-5/6" />
      </div>
    );
  }

  if (isError || blocks === null) {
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
        lang={statute.language}
        ref={containerRef}
        style={READER_STYLE}
      >
        {shown.map((printed) => (
          <Fragment key={printed.anchor}>
            {printed.date !== null && (
              <p className="reader-chrome text-muted-foreground text-xs">
                {printed.date.type === "stated"
                  ? formatValidityRange({
                      format,
                      openEnded: t("statutes.openEnded"),
                      validFrom: printed.date.validFrom,
                      validTo: printed.date.validTo,
                    })
                  : t("statutes.wordingVersionUnknown")}
              </p>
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
      </article>
    </SourceLinkPolicyProvider>
  );
};
