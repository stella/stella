import type { ComponentProps } from "react";

import { useTranslations } from "use-intl";

import { CHAT_FILE_INPUT_ACCEPT } from "@stll/api-contract/chat-file-types";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";

import {
  takeChatFiles,
  useChatFileRefusalNotice,
} from "@/components/chat/chat-files";
import { useOpenChatInInspector } from "@/components/chat/use-request-chat-about";
import { usePermissions } from "@/hooks/use-permissions";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";

/**
 * Checks a contract against a playbook, by the playbook's name; null for
 * someone who may not start a chat.
 */
export const useCheckContract = (): ((name: string) => void) | null => {
  const t = useTranslations();
  const openChat = useOpenChatInInspector();
  const warnRefusedFiles = useChatFileRefusalNotice();
  const canChat = usePermissions({ chat: ["create"] });
  if (!canChat) {
    return null;
  }
  // The contract first: the request reads "the attached contract", so no chat
  // opens for a file it cannot take.
  return (name) =>
    openFilePicker({
      accept: CHAT_FILE_INPUT_ACCEPT,
      onPick: (files) => {
        const { attachments, refusals } = takeChatFiles({ current: [], files });
        warnRefusedFiles(refusals);
        if (attachments.length === 0) {
          return;
        }
        openChat({
          attachments,
          contextMatterIds: [],
          text: t("knowledge.playbooks.checkFirstWords", { name }),
        });
      },
    });
};

export const CheckContractButton = ({
  onCheck,
  size,
  variant,
}: {
  onCheck: () => void;
} & Pick<ComponentProps<typeof Button>, "size" | "variant">) => {
  const t = useTranslations();
  return (
    <CapabilityAction action={{ capability: "chat" }} surface="control">
      {(capabilityProps) => (
        <Button
          onClick={onCheck}
          size={size}
          type="button"
          variant={variant}
          {...capabilityProps}
        >
          {t("knowledge.playbooks.checkContract")}
        </Button>
      )}
    </CapabilityAction>
  );
};
