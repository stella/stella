import { useState } from "react";

import { QueryClientProvider } from "@tanstack/react-query";

import type {
  ChatLocalRunReadiness,
  ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { Menu, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { ChatRunTargetMenu } from "@/components/chat/chat-run-target-menu";
import { AUTOMATIC_APPROVALS } from "@/features/chat/new-chat-target.logic";
import { localRunnersOptions } from "@/features/chat/queries";
import { createAppQueryClient } from "@/lib/react-query";

const ORGANIZATION_ID = "visual-chat-permissions";
const COMPUTER = {
  status: "enabled",
  maxApprovals: "full_auto",
  runners: [
    {
      desktopId: "0192f3a0-6b1c-7d2e-8f30-000000000001",
      appVersion: "0.10.2",
      connected: true,
      lastSeenAt: "2026-11-03T10:00:00.000Z",
      linkedFolders: [],
      harnesses: [
        { id: "codex", state: "needs_login", version: "0.50.0" },
        { id: "claude-code", state: "needs_login", version: "2.1.309" },
        {
          id: "antigravity",
          state: "ready",
          version: "1.0.0",
          capabilities: ["approvals"],
          approvalModes: ["ask", "auto"],
          models: [
            { id: "gemini-neon", label: "Gemini Neon", reasoningEfforts: [] },
          ],
        },
      ],
    },
  ],
} satisfies ChatLocalRunReadiness;

export const ChatPermissionsPlayground = () => {
  const [client] = useState(() => {
    const cache = createAppQueryClient();
    cache.setQueryData(localRunnersOptions(ORGANIZATION_ID).queryKey, COMPUTER);
    return cache;
  });
  const [selected, select] = useState<ChatRunTarget>({
    kind: "local",
    harness: "antigravity",
    model: "gemini-neon",
    approvals: AUTOMATIC_APPROVALS.local,
    reasoningEffort: null,
  });
  return (
    <QueryClientProvider client={client}>
      <Menu>
        <MenuTrigger>Chat permissions</MenuTrigger>
        <MenuPopup align="start" className="w-88 max-w-[calc(100vw-1rem)]">
          <ChatRunTargetMenu
            activeOrganizationId={ORGANIZATION_ID}
            enabled={false}
            selected={selected}
            onSelect={select}
            startedInCloud={null}
          />
        </MenuPopup>
      </Menu>
    </QueryClientProvider>
  );
};
