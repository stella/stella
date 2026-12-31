import type { ReactElement } from "react";

import { useTranslations } from "use-intl";

import { useMainLegalDocument } from "@/components/ai-suggestions/use-main-legal-document";
import { FramePart } from "@/components/frame-part";
import { InspectorLoadFailure } from "@/components/inspector/inspector-load-failure";
import { railChatOpenArgs } from "@/components/inspector/inspector-rail-chat.logic";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { toggleInspectorPane } from "@/components/inspector/inspector-tab-selection";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-tabs-store";
import { TabDraftLeaveConfirmation } from "@/components/inspector/tab-draft-leave-confirmation";
import { useCloseEndedMatterTabs } from "@/components/inspector/use-close-ended-matter-tabs";
import { useInspectorScopeAttached } from "@/components/inspector/use-inspector-scope-attached";
import { useInspectorTabPersistence } from "@/components/inspector/use-inspector-tab-persistence";
import { WordDownloadHost } from "@/components/inspector/word-download-host";
import {
  PUBLIC_RAIL_STATUS,
  PublicInspectorDock,
  PublicInspectorRail,
} from "@/components/public-inspector-rail";
import { PublicTabRail } from "@/components/public-tab-rail";
import { PlaybookPaneLeaveConfirmation } from "@/features/knowledge/playbook-editor/playbook-pane-leave-confirmation";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { useForgetEndedMatters } from "@/lib/workspaces/use-matter-access";

// The full inspector pulls the chat stack in with it. Only a reader with a
// session can reach any of it, so it stays out of this shell's own chunk.
const loadSessionInspector = async () => {
  const module = await import("@/components/public-session-inspector");
  return { default: module.PublicSessionInspector };
};

type PublicMemberInspectorProps = {
  /**
   * Optional override for the lazy member session inspector body. Defaults to
   * `PublicSessionInspector`, which pulls in the full chat and editor chunk.
   * An element, not any node: `null` would read as "no override" and load
   * the chunk anyway.
   */
  sessionInspector?: ReactElement | undefined;
  user: AuthenticatedUser;
};

/**
 * A member's inspector on a public surface: the workspace inspector, with the
 * tabs and the chat they left open, docked beside the page. Mounted through
 * `PublicMemberDock`, which loads it for a member only.
 */
export const PublicMemberInspector = ({
  sessionInspector,
  user,
}: PublicMemberInspectorProps) => {
  const scope = {
    organizationId: user.activeOrganizationId,
    userId: user.id,
  };
  const restored = useInspectorScopeAttached(scope);
  const hasTabs = useInspectorTabsStore((state) => state.tabs.length > 0);
  const minimized = useInspectorTabsStore((state) => state.minimized);
  const expanded = !minimized && hasTabs;
  const openChat = useInspectorTabsStore((state) => state.openChat);
  const legalDocument = useMainLegalDocument();
  const startChat = () => {
    openChat({
      ...railChatOpenArgs({ legalDocument }),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
  };

  return (
    <>
      {/* Beside the dock, not in it: a closed mobile sheet mounts nothing. */}
      <MemberInspectorPersistence scope={scope} />
      <TabDraftLeaveConfirmation />
      <WordDownloadHost
        key={JSON.stringify([user.id, user.activeOrganizationId])}
      />
      <PlaybookPaneLeaveConfirmation />
      {restored ? (
        // The pane widens only for a tab; with none the rail stands alone and
        // the inspector draws its own empty state behind the toggle.
        <PublicInspectorDock expanded={expanded}>
          {/*
            The fallback is the rail, never nothing: the toggle is the only way
            into the pane, and a dock that drops it while the inspector's chunk
            (or anything it opens) loads leaves the reader with a blank column.
          */}
          {sessionInspector ?? (
            <FramePart
              load={loadSessionInspector}
              props={{}}
              place={{
                wrap: (notice) => (
                  <InspectorLoadFailure
                    expanded={expanded}
                    onToggle={hasTabs ? toggleInspectorPane : startChat}
                  >
                    {notice}
                  </InspectorLoadFailure>
                ),
              }}
              pending={<SessionRailPlaceholder startChat={startChat} />}
            />
          )}
        </PublicInspectorDock>
      ) : (
        // Until then the store may hold another member's or organization's.
        <PublicInspectorRail status={PUBLIC_RAIL_STATUS.pending} />
      )}
    </>
  );
};

/**
 * A member's tabs on a public surface are their workspace tabs: the ones they
 * left are restored, and the ones they open here are kept. Mounted beside the
 * inspector's own lazy body, so the restore does not wait for that chunk.
 */
const MemberInspectorPersistence = ({
  scope,
}: {
  scope: InspectorBroadcastScope;
}) => {
  useInspectorTabPersistence(scope);
  useForgetEndedMatters(scope);
  useCloseEndedMatterTabs(scope);
  return null;
};

/**
 * What stands in for the workspace inspector while its chunk loads. Both of
 * its affordances are the tab store's, which needs none of that chunk, so the
 * reader can fold the pane or start a chat before it arrives; the tabs are the
 * inspector's own to draw, and it draws them a frame later.
 */
const SessionRailPlaceholder = ({ startChat }: { startChat: () => void }) => {
  const t = useTranslations();
  const minimized = useInspectorTabsStore((state) => state.minimized);
  return (
    <div className="bg-background flex h-full shadow-lg">
      <PublicTabRail
        chatAction={{
          label: t("chat.newChat"),
          onActivate: startChat,
          status: "enabled",
        }}
        minimized={minimized}
        onToggle={toggleInspectorPane}
      />
    </div>
  );
};
