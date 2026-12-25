import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { useRequestChatAbout } from "@/components/chat/use-request-chat-about";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import {
  OVERVIEW_CHAT_BUTTON,
  OverviewChatContent,
} from "@/routes/_protected.workspaces/$workspaceId/-$viewId.route.pending";

export const OverviewChatAction = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const t = useTranslations();
  const label = t("workspaces.overview.askAboutMatter");
  const requestChatAbout = useRequestChatAbout(workspaceId);

  return (
    <CapabilityAction
      action={{ capability: "ai", actionKind: "chat.send" }}
      surface="control"
    >
      {(capabilityProps) => (
        <Button
          {...OVERVIEW_CHAT_BUTTON}
          aria-label={label}
          onClick={() => requestChatAbout([])}
          {...capabilityProps}
        >
          <OverviewChatContent label={label} />
        </Button>
      )}
    </CapabilityAction>
  );
};
