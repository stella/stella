import { Fragment } from "react";

import { useMatches } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@stll/ui/breadcrumb";
import { cn } from "@stll/ui/utils";

import { declaredBreadcrumbs } from "@/components/breadcrumbs/app-breadcrumbs.logic";
import type { DeclaredBreadcrumb } from "@/components/breadcrumbs/app-breadcrumbs.logic";
import { ChatBreadcrumb } from "@/components/breadcrumbs/chat-breadcrumb";
import { ClausesBreadcrumb } from "@/components/breadcrumbs/clauses-breadcrumb";
import {
  CompanyBreadcrumb,
  CompanyOriginContactBreadcrumb,
} from "@/components/breadcrumbs/company-breadcrumb";
import { ContactBreadcrumb } from "@/components/breadcrumbs/contact-breadcrumb";
import { LibraryBreadcrumb } from "@/components/breadcrumbs/library-breadcrumb";
import { PdfBreadcrumb } from "@/components/breadcrumbs/pdf-breadcrumb";
import { PlaybooksBreadcrumb } from "@/components/breadcrumbs/playbooks-breadcrumb";
import { SearchViewBreadcrumb } from "@/components/breadcrumbs/search-view-breadcrumb";
import { BreadcrumbLink } from "@/components/breadcrumbs/shared";
import {
  SkillBreadcrumb,
  ToolBreadcrumb,
} from "@/components/breadcrumbs/skill-breadcrumb";
import { TemplatesBreadcrumb } from "@/components/breadcrumbs/templates-breadcrumb";
import { WorkspaceBreadcrumb } from "@/components/breadcrumbs/workspace-breadcrumb";
import { getTranslator } from "@/i18n/i18n-store";

/*
 * On a phone the header actions leave the trail too little room, so every
 * item above the current one folds away whole. The current item takes the
 * rest of the bar and truncates. Between the phone and desktop widths an
 * ellipsis indicates the folded items when the bar has room. A wider
 * window keeps every item reachable and truncates them instead, so a link to
 * a parent never disappears beside a busy header. A crumb component may draw
 * several items, so the fold works on the drawn items, and the ellipsis shows
 * only when there is an item to fold (its two fold items, then at least item,
 * separator, item).
 *
 * A trail with an item marked `data-crumb-keep` shortens in order: the items in
 * the middle first, then the first one, and the kept ones last, down to a
 * width that still holds a name and the button beside it. In a narrow trail
 * only the nearest item above them stays. Where not even that fits beside a busy
 * header, the items above the kept ones fold away, so a kept item's button never
 * leaves the bar. A kept item that says a save failed holds room for those words
 * too. In every other trail each item sets its own limits.
 *
 * The list fills the bar rather than sizing to its items: a crumb that takes
 * "the rest of the bar" (`flex-1`, the chat title) then shares real free
 * space instead of depending on how the engine sizes a zero-basis item inside
 * a list sized to its content, which left the title cut short beside an empty
 * header in the desktop app.
 */
const APP_CRUMB_LIST_CLASS = cn(
  "min-w-0 flex-1 flex-nowrap overflow-x-clip",
  "max-md:[&>li:not(:last-child,[data-crumb-fold])]:hidden",
  "max-md:[&>li:last-child]:min-w-0",
  "max-md:[&>li:last-child]:flex-1",
  "md:[&>[data-crumb-fold]]:hidden",
  "[&>[data-crumb-keep]]:min-w-6",
  "[&>[data-crumb-keep]:has(button)]:min-w-14",
  "[&>[data-crumb-keep]:has([role=alert])]:min-w-[min(12rem,100%)]",
  "md:[&:has(>[data-crumb-keep])>[data-slot=breadcrumb-item]:not(:last-child,[data-crumb-keep])]:min-w-6",
  "md:[&:has(>[data-crumb-keep])>[data-slot=breadcrumb-item]:nth-child(n+4):not(:last-child,[data-crumb-keep])]:shrink-20000",
  "md:[&:has(>[data-crumb-keep])>[data-slot=breadcrumb-item]:nth-child(3):not(:last-child,[data-crumb-keep])]:shrink-4000",
  // The nearest item above keeps its icon and a short word: a cut stroke of its
  // first letter reads as a fault, and its icon alone is no link.
  "md:[&:has(>[data-crumb-keep])>[data-slot=breadcrumb-item]:not([data-crumb-keep]):has(svg):has(+li+[data-crumb-keep])]:min-w-16",
  "md:pointer-coarse:[&:has(>[data-crumb-keep])>[data-slot=breadcrumb-item]:not([data-crumb-keep]):has(svg):has(+li+[data-crumb-keep])]:min-w-24",
  // The least width of: that item and a kept one; the same and a second one.
  "@max-[12rem]/trail:[&:has(>[data-crumb-keep])>li:not([data-crumb-keep],[data-crumb-keep]~li)]:hidden",
  "@max-[17.5rem]/trail:[&:has(>[data-crumb-keep]~[data-crumb-keep])>li:not([data-crumb-keep],[data-crumb-keep]~li)]:hidden",
  // Too little for a word of each: the nearest item above stays the way back.
  "@max-[30rem]/trail:[&:has(>[data-crumb-keep])>li:not([data-crumb-keep],[data-crumb-keep]~li,:has(+[data-crumb-keep]),:has(+li+[data-crumb-keep]))]:hidden",
  "@max-[23.75rem]/trail:[&:has(>[data-crumb-keep]_[role=alert])>li:not([data-crumb-keep],[data-crumb-keep]~li)]:hidden",
  "[&:not(:has(>li:nth-child(5)))>[data-crumb-fold]]:hidden",
);

export const AppBreadcrumbs = () => {
  useTranslations();
  const t = getTranslator();
  const matches = useMatches();

  const declared = declaredBreadcrumbs(matches);
  const breadcrumbs = declared.map(
    ({ decision, key }, index) =>
      [
        key,
        renderBreadcrumb({
          decision,
          params: matches.at(-1)?.params ?? {},
          translatedLabel:
            decision.type === "label" ? t(decision.labelKey) : undefined,
          beforeSearchView:
            declared.at(index + 1)?.decision.type === "search-view",
        }),
      ] as const,
  );

  return (
    <Breadcrumb
      className="@container/trail flex min-w-0 flex-1"
      aria-label={t("common.breadcrumb")}
    >
      <BreadcrumbList className={APP_CRUMB_LIST_CLASS}>
        <BreadcrumbItem className="shrink-0 max-sm:hidden" data-crumb-fold="">
          <BreadcrumbEllipsis />
        </BreadcrumbItem>
        <BreadcrumbSeparator
          className="shrink-0 max-sm:hidden"
          data-crumb-fold=""
        />
        {breadcrumbs.map(([key, breadcrumb], index) => (
          <Fragment key={key}>
            {index !== 0 && <BreadcrumbSeparator className="shrink-0" />}
            {breadcrumb}
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
};

function renderBreadcrumb({
  beforeSearchView,
  decision,
  params,
  translatedLabel,
}: {
  decision: DeclaredBreadcrumb;
  params: Record<string, string | undefined>;
  translatedLabel: string | undefined;
  /** The next crumb is a view this route's search opened. */
  beforeSearchView: boolean;
}) {
  switch (decision.type) {
    case "label":
      return (
        <BreadcrumbLink activeWithoutSearch={beforeSearchView} to={decision.to}>
          {translatedLabel}
        </BreadcrumbLink>
      );
    case "search-view":
      return <SearchViewBreadcrumb view={decision.view} />;
    case "search-origin":
      // One origin so far: a contact.
      return <CompanyOriginContactBreadcrumb />;
    case "entity":
      return renderEntityBreadcrumb(decision.entity, params);
    case "knowledge-detail":
      return renderKnowledgeDetailBreadcrumb(decision.detail);
    default:
      decision satisfies never;
      return panic("Unhandled breadcrumb decision");
  }
}

function renderEntityBreadcrumb(
  entity: Extract<DeclaredBreadcrumb, { type: "entity" }>["entity"],
  params: Record<string, string | undefined>,
) {
  switch (entity) {
    case "pdf":
      return <PdfBreadcrumb />;
    case "matter":
      return params["workspaceId"] ? (
        <WorkspaceBreadcrumb workspaceId={params["workspaceId"]} />
      ) : null;
    case "contact":
      return params["contactId"] ? (
        <ContactBreadcrumb contactId={params["contactId"]} />
      ) : null;
    case "chat":
      return params["threadId"] ? (
        <ChatBreadcrumb
          threadId={params["threadId"]}
          workspaceId={params["workspaceId"]}
        />
      ) : null;
    default:
      entity satisfies never;
      return panic("Unhandled entity breadcrumb");
  }
}

function renderKnowledgeDetailBreadcrumb(
  detail: Extract<DeclaredBreadcrumb, { type: "knowledge-detail" }>["detail"],
) {
  switch (detail) {
    case "clauses":
      return <ClausesBreadcrumb />;
    case "company":
      return <CompanyBreadcrumb />;
    case "library":
      return <LibraryBreadcrumb />;
    case "playbooks":
      return <PlaybooksBreadcrumb />;
    case "skill":
      return <SkillBreadcrumb />;
    case "tool":
      return <ToolBreadcrumb />;
    case "templates":
      return <TemplatesBreadcrumb />;
    default:
      detail satisfies never;
      return panic("Unhandled knowledge detail breadcrumb");
  }
}
