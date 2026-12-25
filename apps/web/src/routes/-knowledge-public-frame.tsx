import type { ReactElement } from "react";

import { Link, useRouterState } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Separator } from "@stll/ui/separator";
import { TruncatedText } from "@stll/ui/truncated-text";

import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { toggleInspectorPane } from "@/components/inspector/inspector-tab-selection";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { PublicWorkspaceShell } from "@/components/public-workspace-shell";
import { PanelTrigger, SidebarTrigger, useSidebar } from "@/components/sidebar";
import { publicKnowledgeSource } from "@/features/knowledge/public/public-knowledge";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  knowledgeSections,
  publicSectionPath,
} from "@/lib/knowledge/navigation";

/** Knowledge for a visitor without an account: the public shell with a
 *  Knowledge breadcrumb in its top bar. */
export const KnowledgePublicFrame = ({
  children,
}: {
  children: ReactElement;
}) => (
  <PublicWorkspaceShell content={children} topBar={<KnowledgePublicTopBar />} />
);

/**
 * The name the matched route chose to show, if it carries one.
 *
 * Typed `unknown` on purpose: the deepest match is any route in the tree.
 */
const routeDisplayName = (loaderData: unknown): string | null =>
  typeof loaderData === "object" &&
  loaderData !== null &&
  "displayName" in loaderData &&
  typeof loaderData.displayName === "string"
    ? loaderData.displayName
    : null;

/** A phone has no rail beside the page, so the bar opens a member's pane. */
const MemberPaneTrigger = () => {
  const t = useTranslations();
  const hasTabs = useInspectorTabsStore((state) => state.tabs.length > 0);
  const minimized = useInspectorTabsStore((state) => state.minimized);
  const openChat = useInspectorTabsStore((state) => state.openChat);
  const paneLabel = minimized
    ? t("inspector.showPane")
    : t("inspector.hidePane");

  return (
    <PanelTrigger
      className="ms-auto -me-1"
      label={hasTabs ? paneLabel : t("inspector.openChat")}
      onClick={() => {
        if (hasTabs) {
          toggleInspectorPane();
          return;
        }
        openChat({ focus: INSPECTOR_FOCUS_INTENT.claim });
      }}
      side="right"
    />
  );
};

const KnowledgePublicTopBar = () => {
  const t = useTranslations();
  const member = useMaybeAuthenticatedUser();
  const { isMobile } = useSidebar();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const entryName = useRouterState({
    select: (state) => routeDisplayName(state.matches.at(-1)?.loaderData),
  });
  const { available: templatesAvailable } =
    publicKnowledgeSource.useCatalogueTemplatesAvailable();
  const visibleSections = knowledgeSections.filter(
    ({ key }) => key !== "templates" || templatesAvailable,
  );
  const section = visibleSections.find(
    ({ to }) => pathname === to || pathname.startsWith(`${to}/`),
  );
  const sectionTo = section === undefined ? null : publicSectionPath(section);

  return (
    <header className="bg-sidebar border-sidebar-border flex h-12 shrink-0 items-center gap-2 overflow-hidden border-b px-4">
      {isMobile && (
        <>
          <SidebarTrigger className="-ms-1" />
          <Separator className="me-2 h-4" orientation="vertical" />
        </>
      )}
      <nav
        aria-label={t("navigation.knowledge")}
        className="flex min-w-0 items-center gap-1.5 text-sm"
      >
        <Link
          className="text-muted-foreground hover:text-foreground shrink-0"
          to="/knowledge"
        >
          {t("navigation.knowledge")}
        </Link>
        {section !== undefined && sectionTo !== null && (
          <>
            <span className="text-foreground-placeholder">/</span>
            <Link
              className="text-muted-foreground hover:text-foreground shrink-0"
              to={sectionTo}
            >
              {t(section.titleKey)}
            </Link>
          </>
        )}
        {entryName !== null && (
          <>
            <span className="text-foreground-placeholder">/</span>
            <TruncatedText className="text-foreground font-medium" dir="auto">
              {entryName}
            </TruncatedText>
          </>
        )}
      </nav>
      {isMobile && member !== null && <MemberPaneTrigger />}
    </header>
  );
};
