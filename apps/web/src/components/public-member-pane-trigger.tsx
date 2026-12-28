import { useTranslations } from "use-intl";

import { useMainLegalDocument } from "@/components/ai-suggestions/use-main-legal-document";
import { railChatOpenArgs } from "@/components/inspector/inspector-rail-chat.logic";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { toggleInspectorPane } from "@/components/inspector/inspector-tab-selection";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useInspectorScopeAttached } from "@/components/inspector/use-inspector-scope-attached";
import { PanelTrigger, useSidebar } from "@/components/sidebar";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

/**
 * Opens a member's pane from a public page's top bar on a phone, which has no
 * rail beside the page.
 */
export const PublicMemberPaneTrigger = () => {
  const user = useMaybeAuthenticatedUser();
  const { isMobile } = useSidebar();
  return isMobile && user !== null ? <MemberPaneTrigger user={user} /> : null;
};

const MemberPaneTrigger = ({ user }: { user: AuthenticatedUser }) => {
  const t = useTranslations();
  // Until the member's own tabs are back, an empty store does not mean that
  // they have none.
  const restored = useInspectorScopeAttached({
    organizationId: user.activeOrganizationId,
    userId: user.id,
  });
  const hasTabs = useInspectorTabsStore((state) => state.tabs.length > 0);
  const minimized = useInspectorTabsStore((state) => state.minimized);
  const openChat = useInspectorTabsStore((state) => state.openChat);
  const legalDocument = useMainLegalDocument();
  const paneLabel = minimized
    ? t("inspector.showPane")
    : t("inspector.hidePane");

  return (
    <PanelTrigger
      className="ms-auto -me-1"
      disabled={!restored}
      disabledReason={t("common.loading")}
      label={restored && !hasTabs ? t("inspector.openChat") : paneLabel}
      onClick={() => {
        if (hasTabs) {
          toggleInspectorPane();
          return;
        }
        openChat({
          ...railChatOpenArgs({ legalDocument }),
          focus: INSPECTOR_FOCUS_INTENT.claim,
        });
      }}
      side="right"
    />
  );
};
