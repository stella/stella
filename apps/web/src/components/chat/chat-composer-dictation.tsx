import { useState } from "react";
import type { ReactElement } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DictateIcon } from "@stll/ui/icons";

import type { ChatEditorController } from "@/components/chat-editor-provider";
import type { ComposerContextMenuProps } from "@/components/chat/composer-plus-menu";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

import type { DictationSession } from "./dictation-session";

export type DictationProps = {
  context: Pick<ComposerContextMenuProps, "threadRef"> | undefined;
  controller: Pick<ChatEditorController, "editor" | "focus" | "setContent">;
  disabled: boolean;
};

// A take belongs to one chat in one organization, including during recovery.
export const dictationOwnerKey = (
  organizationId: string | undefined,
  threadKey: string,
) => JSON.stringify([organizationId, threadKey]);

const loadSession = async () => await import("./dictation-session");

export const ChatComposerDictation = ({
  blank,
  children,
  guideAnchorsEnabled,
  isGenerating,
  ...props
}: DictationProps & {
  blank: boolean;
  children: ReactElement;
  guideAnchorsEnabled: boolean;
  isGenerating: boolean;
}) => {
  const t = useTranslations();
  const [Session, setSession] = useState<typeof DictationSession>();
  const [loading, setLoading] = useState(false);
  const start = async () => {
    setLoading(true);
    const loaded = await Result.tryPromise(loadSession);
    setLoading(false);
    if (Result.isError(loaded)) {
      notifyUserError(loaded.error, t("chat.dictationFailed"));
      return;
    }
    setSession(() => loaded.value.DictationSession);
  };
  if (Session) {
    return (
      <>
        <Session {...props} done={() => setSession(undefined)} />
        {isGenerating && children}
      </>
    );
  }
  if ((!blank || isGenerating) && !loading) {
    return children;
  }
  return (
    <Button
      {...guideAnchor(
        GUIDE_ANCHORS.chatSend,
        guideAnchorsEnabled && !isGenerating,
      )}
      aria-label={t("chat.dictate")}
      disabled={props.disabled || loading}
      disabledReason={t("chat.dictate")}
      onClick={() => detached(start(), "chat-composer-dictation.start")}
      size="icon-round"
      type="button"
      variant="composer"
    >
      <DictateIcon aria-hidden="true" className="size-3.5" />
    </Button>
  );
};
