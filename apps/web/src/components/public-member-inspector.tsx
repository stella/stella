import { lazy, Suspense } from "react";
import type { ReactElement, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { DirectionalIcon } from "@stll/ui/directional-icon";
import { PanelRightIcon } from "@stll/ui/icons";
import { InspectorRailIconButton } from "@stll/ui/inspector";
import { WorkspaceEndRail } from "@stll/ui/workspace-shell";
import type { WorkspaceEndRailChatAction } from "@stll/ui/workspace-shell";

import { useMainLegalDocument } from "@/components/ai-suggestions/use-main-legal-document";
import { railChatOpenArgs } from "@/components/inspector/inspector-rail-chat.logic";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { toggleInspectorPane } from "@/components/inspector/inspector-tab-selection";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { MarkdownDraftLeaveConfirmation } from "@/components/inspector/markdown-draft-leave-confirmation";
import { useCloseEndedMatterTabs } from "@/components/inspector/use-close-ended-matter-tabs";
import { useInspectorTabPersistence } from "@/components/inspector/use-inspector-tab-persistence";
import { PublicInspectorDock } from "@/components/public-inspector-rail";
import Tooltip from "@/components/tooltip";
import { PlaybookPaneLeaveConfirmation } from "@/features/knowledge/playbook-editor/playbook-pane-leave-confirmation";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { useForgetEndedMatters } from "@/lib/workspaces/use-matter-access";

// The full inspector pulls the chat stack in with it. Only a reader with a
// session can reach any of it, so it stays out of this shell's own chunk.
const LazySessionInspector = lazy(async () => {
  const module = await import("@/components/public-session-inspector");
  return { default: module.PublicSessionInspector };
});

type PublicMemberInspectorProps = {
  /**
   * Optional override for the lazy member session inspector body. Defaults to
   * `LazySessionInspector`, which pulls in the full chat and editor chunk.
   * An element, not any node: `null` would read as "no override" and load
   * the chunk anyway.
   */
  sessionInspector?: ReactElement | undefined;
  user: AuthenticatedUser;
};

/**
 * A member's inspector on a public surface: the workspace inspector, with the
 * tabs and the chat they left open, docked beside the page.
 */
export const PublicMemberInspector = ({
  sessionInspector,
  user,
}: PublicMemberInspectorProps) => {
  const hasTabs = useInspectorTabsStore((state) => state.tabs.length > 0);
  const minimized = useInspectorTabsStore((state) => state.minimized);

  return (
    <>
      {/* Beside the dock, not in it: a closed mobile sheet mounts nothing. */}
      <MemberInspectorPersistence user={user} />
      <MarkdownDraftLeaveConfirmation />
      <PlaybookPaneLeaveConfirmation />
      {/* The pane widens only for a tab; with none the rail stands alone and
          the inspector draws its own empty state behind the toggle. */}
      <PublicInspectorDock expanded={!minimized && hasTabs}>
        {/*
          The fallback is the rail, never nothing: the toggle is the only way
          into the pane, and a dock that drops it while the inspector's chunk
          (or anything it opens) loads leaves the reader with a blank column.
        */}
        <Suspense fallback={<SessionRailPlaceholder />}>
          {sessionInspector ?? <LazySessionInspector />}
        </Suspense>
      </PublicInspectorDock>
    </>
  );
};

/**
 * A member's tabs on a public surface are their workspace tabs: the ones they
 * left are restored, and the ones they open here are kept. Mounted with the
 * dock rather than the lazily loaded inspector, so the restore lands before a
 * reader below asks for its document's chat.
 */
const MemberInspectorPersistence = ({ user }: { user: AuthenticatedUser }) => {
  const scope = {
    organizationId: user.activeOrganizationId,
    userId: user.id,
  };
  useInspectorTabPersistence(scope);
  useForgetEndedMatters(scope);
  useCloseEndedMatterTabs(scope);
  return null;
};

type PublicTabRailProps = {
  chatAction: WorkspaceEndRailChatAction;
  /** The tabs the dock draws, if it has any of its own to draw. */
  children?: ReactNode;
  minimized: boolean;
  onToggle: () => void;
};

/**
 * The rail every public dock with tabs stands on: one definition, so the toggle
 * reads and behaves the same whether the pane behind it is the workspace
 * inspector, the registry views, or still loading.
 */
export const PublicTabRail = ({
  chatAction,
  children,
  minimized,
  onToggle,
}: PublicTabRailProps) => {
  const t = useTranslations();
  const toggleLabel = minimized
    ? t("inspector.showPane")
    : t("inspector.hidePane");

  return (
    <WorkspaceEndRail
      chatAction={chatAction}
      className="h-full"
      label={t("inspector.title")}
      topAction={
        <Tooltip
          content={toggleLabel}
          render={
            <InspectorRailIconButton
              aria-label={toggleLabel}
              onClick={onToggle}
            />
          }
        >
          <DirectionalIcon className="size-4" icon={PanelRightIcon} />
        </Tooltip>
      }
    >
      {children}
    </WorkspaceEndRail>
  );
};

/**
 * What stands in for the workspace inspector while its chunk loads. Both of
 * its affordances are the tab store's, which needs none of that chunk, so the
 * reader can fold the pane or start a chat before it arrives; the tabs are the
 * inspector's own to draw, and it draws them a frame later.
 */
const SessionRailPlaceholder = () => {
  const t = useTranslations();
  const minimized = useInspectorTabsStore((state) => state.minimized);
  const openChat = useInspectorTabsStore((state) => state.openChat);
  const legalDocument = useMainLegalDocument();

  return (
    <div className="bg-background flex h-full shadow-lg">
      <PublicTabRail
        chatAction={{
          label: t("chat.newChat"),
          onActivate: () => {
            openChat({
              ...railChatOpenArgs({ legalDocument }),
              focus: INSPECTOR_FOCUS_INTENT.claim,
            });
          },
          status: "enabled",
        }}
        minimized={minimized}
        onToggle={toggleInspectorPane}
      />
    </div>
  );
};
