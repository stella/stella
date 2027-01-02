import { useState } from "react";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";

import {
  CitedProvisionExpansion as ProvisionExpansion,
  CitedProvisionLink as ProvisionLink,
  CitedProvisionPeek,
} from "@stll/decision-reader/cited-provision";
import type { FullProvisionRead } from "@stll/decision-reader/cited-provision";
import { fullProvisionOutcome } from "@stll/decision-reader/provision-card.logic";
import type { CitedWording } from "@stll/decision-reader/provision-card.logic";
import type { CitedProvisionTarget } from "@stll/decision-reader/reader-types";

import {
  keepReadingPosition,
  readerScrollOwner,
} from "@/components/legal-reader/reader-position";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { provisionAsRead } from "@/lib/statutes/provision-link";
import {
  provisionInVersionOptions,
  provisionPreviewOptions,
} from "@/lib/statutes/provision-preview";
import { createStatuteLinkTarget } from "@/lib/statutes/statute-route";
import { useLoadedProvisionPreview } from "@/lib/statutes/use-loaded-provision-preview";
import { useQueryViewError, useQueryViewErrors } from "@/lib/use-query-view";

const citationPreviewKey = ({ document, payload }: CitedProvisionTarget) => ({
  anchor: payload.anchorId,
  citedAnchor: payload.highlightAnchorId,
  day: payload.wording.day,
  documentId: document.id,
});

type CitedWordingsArgs = {
  citations: readonly CitedProvisionTarget[];
  /** False while nothing is showing the wording, so nothing is read for it. */
  enabled: boolean;
};

/**
 * The wording each citation points at: the one the decision's list carried,
 * or a read of its own. The hover card and the paragraph card ask under the
 * same key, so unfolding a citation the reader has already hovered costs no
 * second read. A read that failed or found nothing answers null.
 */
const useCitedWordings = ({
  citations,
  enabled,
}: CitedWordingsArgs): CitedWording[] => {
  const reads = useQueries({
    queries: citations.map((target) => ({
      ...provisionPreviewOptions(citationPreviewKey(target)),
      enabled: enabled && target.preview === null,
    })),
  });
  const views = reads.map((read) => queryView(read));
  useQueryViewErrors(views, "useCitedWordings:query");
  return citations.map((target, index) => {
    if (target.preview !== null) {
      return { target, wording: target.preview };
    }
    const view = views.at(index) ?? panic("A citation without its read");
    switch (view.type) {
      case "items":
        return { target, wording: view.items };
      case "pending":
        return { target, wording: undefined };
      case "empty":
      case "error":
        return { target, wording: null };
      default:
        view satisfies never;
        return panic("Unhandled provision wording read");
    }
  });
};

type FullProvisionArgs = {
  first: CitedProvisionTarget;
  /** False until the reader asks for the whole provision. */
  enabled: boolean;
};

/** The whole provision around the cited parts, read when the reader asks. */
const useFullProvision = ({ enabled, first }: FullProvisionArgs) => {
  const read = useQuery({
    ...provisionInVersionOptions({
      anchor: first.payload.anchorId,
      day: first.payload.wording.day,
      documentId: first.document.id,
    }),
    enabled,
  });
  const view = queryView(read);
  useQueryViewError(view, "useFullProvision:query");
  return {
    full: {
      isPending: read.isFetching || view.type === "pending",
      whole:
        view.type === "items" && view.items.type === "wording"
          ? view.items.wording
          : null,
    } satisfies FullProvisionRead,
    refetch: read.refetch,
  };
};

const FULL_PROVISION = { cited: "cited", full: "full" } as const;
type FullProvisionState = keyof typeof FULL_PROVISION;

/**
 * One cited provision under the paragraph that cites it. Every citation of
 * the provision in the paragraph shares the card.
 */
export const CitedProvisionExpansion = ({
  citations,
  placement = "inline",
}: {
  citations: readonly CitedProvisionTarget[];
  placement?: "gutter" | "inline";
}) => {
  const [shown, setShown] = useState<FullProvisionState>(FULL_PROVISION.cited);
  const first = citations.at(0) ?? panic("A provision card without citations");
  const wordings = useCitedWordings({ citations, enabled: true });
  const { full, refetch } = useFullProvision({
    enabled: shown === FULL_PROVISION.full,
    first,
  });

  const onToggleFull = (event: MouseEvent<HTMLButtonElement>) => {
    const toggle = event.currentTarget;
    keepReadingPosition(
      { anchor: toggle, scroller: readerScrollOwner(toggle) },
      () => {
        if (
          shown === FULL_PROVISION.cited &&
          fullProvisionOutcome(full).type === "unavailable"
        ) {
          // A successful miss stays fresh; enabling alone would reuse it.
          detached(refetch(), "legal-reader.full-provision");
        }
        setShown((current) =>
          current === FULL_PROVISION.full
            ? FULL_PROVISION.cited
            : FULL_PROVISION.full,
        );
      },
    );
  };

  return (
    <ProvisionExpansion
      citations={citations}
      full={full}
      onToggleFull={onToggleFull}
      placement={placement}
      showsFull={shown === FULL_PROVISION.full}
      wordings={wordings}
    />
  );
};

/**
 * The peek's body. Mounted only while the peek is open, so a decision that
 * cites dozens of provisions reads none of their wording up front.
 */
const CitedProvisionPeekBody = ({
  provision,
}: {
  provision: CitedProvisionTarget;
}) => (
  <CitedProvisionPeek
    provision={provision}
    wordings={useCitedWordings({ citations: [provision], enabled: true })}
  />
);

export const CitedProvisionLink = ({
  children,
  className,
  provision,
}: {
  children: ReactNode;
  className?: string | undefined;
  provision: CitedProvisionTarget;
}) => (
  <ProvisionLink
    body={<CitedProvisionPeekBody provision={provision} />}
    className={className}
    provision={provision}
  >
    {children}
  </ProvisionLink>
);

type ProvisionPageLinkProps = ComponentProps<"a"> & {
  provision: CitedProvisionTarget;
};

/** Follows the wording the card beside it shows once that is read. */
const ProvisionPageLink = ({
  provision,
  // The provision settles the address; the link opens in place.
  href: _href,
  target: _target,
  ...props
}: ProvisionPageLinkProps) => {
  const { document, payload, preview } = provision;
  const loaded = useLoadedProvisionPreview(citationPreviewKey(provision));
  return (
    <Link
      {...props}
      {...provisionAsRead({
        anchorId: payload.anchorId,
        citedAnchorId: payload.highlightAnchorId,
        day: payload.wording.day,
        preview: preview ?? loaded,
      })}
      {...createStatuteLinkTarget({
        country: document.country,
        documentId: document.id,
        eli: document.eli,
        slug: document.slug,
        versionValidFrom: document.versionValidFrom,
      })}
    />
  );
};

/** The provision on its act's own page, as the reader's actions link to it. */
export const provisionPageLink = (provision: CitedProvisionTarget) => (
  <ProvisionPageLink provision={provision} />
);
