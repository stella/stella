import { Fragment } from "react";

import { useMatches } from "@tanstack/react-router";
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
import { ContactBreadcrumb } from "@/components/breadcrumbs/contact-breadcrumb";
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
 * item above the current one folds away whole and an ellipsis stands in for
 * them; the current item takes the rest of the bar and truncates. A wider
 * window keeps every item reachable and truncates them instead, so a link to
 * a parent never disappears beside a busy header. A crumb component may draw
 * several items, so the fold works on the drawn items, and the ellipsis shows
 * only when there is an item to fold (its two fold items, then at least item,
 * separator, item).
 *
 * The list fills the bar rather than sizing to its items: a crumb that takes
 * "the rest of the bar" (`flex-1`, the chat title) then shares real free
 * space instead of depending on how the engine sizes a zero-basis item inside
 * a list sized to its content, which left the title cut short beside an empty
 * header in the desktop app.
 */
const APP_CRUMB_LIST_CLASS = cn(
  "min-w-0 flex-1 flex-nowrap overflow-hidden",
  "max-md:[&>li:not(:last-child,[data-crumb-fold])]:hidden",
  "max-md:[&>li:last-child]:min-w-0",
  "max-md:[&>li:last-child]:flex-1",
  "md:[&>[data-crumb-fold]]:hidden",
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
    <Breadcrumb className="flex min-w-0 flex-1">
      <BreadcrumbList className={APP_CRUMB_LIST_CLASS}>
        <BreadcrumbItem className="shrink-0" data-crumb-fold="">
          <BreadcrumbEllipsis />
        </BreadcrumbItem>
        <BreadcrumbSeparator className="shrink-0" data-crumb-fold="" />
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
  if (decision.type === "label") {
    return (
      <BreadcrumbLink activeWithoutSearch={beforeSearchView} to={decision.to}>
        {translatedLabel}
      </BreadcrumbLink>
    );
  }
  if (decision.type === "search-view") {
    return <SearchViewBreadcrumb view={decision.view} />;
  }
  if (decision.type === "entity") {
    if (decision.entity === "pdf") {
      return <PdfBreadcrumb />;
    }
    if (decision.entity === "matter" && params["workspaceId"]) {
      return <WorkspaceBreadcrumb workspaceId={params["workspaceId"]} />;
    }
    if (decision.entity === "contact" && params["contactId"]) {
      return <ContactBreadcrumb contactId={params["contactId"]} />;
    }
    if (decision.entity === "chat" && params["threadId"]) {
      return (
        <ChatBreadcrumb
          threadId={params["threadId"]}
          workspaceId={params["workspaceId"]}
        />
      );
    }
    return null;
  }
  if (decision.detail === "clauses") {
    return <ClausesBreadcrumb />;
  }
  if (decision.detail === "playbooks") {
    return <PlaybooksBreadcrumb />;
  }
  if (decision.detail === "skill") {
    return <SkillBreadcrumb />;
  }
  if (decision.detail === "tool") {
    return <ToolBreadcrumb />;
  }
  return <TemplatesBreadcrumb />;
}
