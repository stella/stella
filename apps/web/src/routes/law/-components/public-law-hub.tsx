import type { PropsWithChildren, ReactNode } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ChevronRightIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import type { CaseLawBrowseTarget } from "@/features/case-law/browse-path";
import { createCaseLawBrowsePath } from "@/features/case-law/browse-path";
import { useHydrated } from "@/hooks/use-hydrated";

/**
 * The crawlable hubs of the public law database: a heading, one sentence,
 * and plain server-rendered links to the next level down. No client state:
 * the page is complete in the server's HTML.
 */

/**
 * The hub's region and its scroll area, around the page's shell; the pending
 * view (`PublicLawHubPending`) draws the same boxes without the scrolling.
 */
export const PublicLawHubScroll = ({ children }: PropsWithChildren) => (
  <div className="flex min-h-0 flex-1 flex-col">
    <ScrollArea className="min-h-0 flex-1">{children}</ScrollArea>
  </div>
);

/** A hub's heading and its one sentence. */
export const PublicLawHubHeader = ({
  description,
  title,
}: {
  description: string;
  title: string;
}) => (
  <header className="flex flex-col gap-1">
    <Heading className="wrap-break-word" level={1} variant="title">
      {title}
    </Heading>
    <p className="sr-only">{description}</p>
  </header>
);

const LINK_CLASS =
  "hover:bg-muted focus-visible:ring-ring inline-flex min-h-12 min-w-0 items-center gap-3 rounded-md px-2 text-sm wrap-anywhere focus-visible:ring-2";

/** Keep every link in the server HTML, even with JavaScript off. */
const INITIAL_ROWS = 12;
const HUB_GRID = "grid grid-cols-1 gap-x-8 @2xl/hub:grid-cols-2";

export const PublicLawHubSection = ({
  children,
  heading,
}: {
  children: readonly ReactNode[];
  heading?: string | undefined;
}) => {
  const t = useTranslations();
  // Until the disclosure works, every court must be reachable without it.
  const hydrated = useHydrated();
  const split =
    hydrated && children.length > INITIAL_ROWS + 1
      ? INITIAL_ROWS
      : children.length;
  return (
    <section className="@container/hub flex flex-col gap-2">
      {heading && (
        <Heading level={2} variant="section">
          {heading}
        </Heading>
      )}
      <ul className={HUB_GRID}>{children.slice(0, split)}</ul>
      {split < children.length && (
        <Collapsible>
          <CollapsibleTrigger className="group flex min-h-11 items-center">
            <span className="text-muted-foreground hover:text-foreground text-sm group-aria-expanded:hidden">
              {t("common.showMore")}
            </span>
            <span className="text-muted-foreground hover:text-foreground hidden text-sm group-aria-expanded:inline">
              {t("common.showLess")}
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel keepMounted>
            <ul className={HUB_GRID}>{children.slice(split)}</ul>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </section>
  );
};

type BrowseLinkProps = PropsWithChildren<{
  prominent?: boolean;
  countryParam: string;
  target: CaseLawBrowseTarget;
}>;

/** A link into the browse tree, rendered as a plain `<a href>`. */
export const CaseLawBrowseLink = ({
  prominent = false,
  children,
  countryParam,
  target,
}: BrowseLinkProps) => {
  const prefix = `/law/${countryParam}/courts/`;
  const splat = createCaseLawBrowsePath(countryParam, target).slice(
    prefix.length,
  );
  return (
    <Link
      className={cn(
        prominent
          ? "inline-flex min-h-11 items-center gap-1 text-base font-medium underline-offset-4 hover:underline"
          : LINK_CLASS,
      )}
      params={{ country: countryParam, _splat: splat }}
      to="/law/$country/courts/$"
    >
      {children}
      {prominent && (
        <DirectionalIcon
          className="text-muted-foreground size-4"
          icon={ChevronRightIcon}
        />
      )}
    </Link>
  );
};

export const PublicLawHubItem = ({
  children,
  meta,
}: PropsWithChildren<{ meta?: string | null }>) => (
  <li className="hover:bg-muted relative flex min-h-12 min-w-0 items-center gap-2 border-b pe-2 [&>a]:flex-1 [&>a]:after:absolute [&>a]:after:inset-0">
    {children}
    {meta ? (
      <span className="text-muted-foreground text-end text-sm tabular-nums">
        {meta}
      </span>
    ) : null}
    <DirectionalIcon
      className="text-muted-foreground size-4 shrink-0"
      icon={ChevronRightIcon}
    />
  </li>
);

type PagerProps = {
  countryParam: string;
  /** The listing's first page; the pager links its siblings. */
  target: Extract<CaseLawBrowseTarget, { page: number }>;
  hasNext: boolean;
};

/**
 * Numbered links to every page before this one and to the next, so each
 * page of a period is one link from its predecessor and the first page is
 * one link from all of them.
 */
export const CaseLawBrowsePager = ({
  countryParam,
  hasNext,
  target,
}: PagerProps) => {
  const t = useTranslations();
  const pages = Array.from(
    { length: target.page + (hasNext ? 1 : 0) },
    (_, index) => index + 1,
  );
  if (pages.length <= 1) {
    return null;
  }
  return (
    <nav
      aria-label={t("caseLaw.pagination.label")}
      className="flex flex-wrap gap-1"
    >
      {pages.map((page) =>
        page === target.page ? (
          <span
            aria-current="page"
            className="bg-muted inline-flex min-h-11 items-center rounded-md px-3 text-sm"
            key={page}
          >
            {t("common.page", { page: String(page) })}
          </span>
        ) : (
          <CaseLawBrowseLink
            countryParam={countryParam}
            key={page}
            target={{ ...target, page }}
          >
            {t("common.page", { page: String(page) })}
          </CaseLawBrowseLink>
        ),
      )}
    </nav>
  );
};

/** The trail of hubs above a page: jurisdiction, court, year, month. */
export const PublicLawHubCrumbs = ({
  items,
}: {
  items: readonly { key: string; link: ReactNode }[];
}) => (
  <nav className="text-muted-foreground flex flex-wrap items-center gap-1 text-xs">
    {items.map(({ key, link }, index) => (
      <span className="inline-flex items-center gap-1" key={key}>
        {index > 0 ? <span aria-hidden="true">/</span> : null}
        {link}
      </span>
    ))}
  </nav>
);
