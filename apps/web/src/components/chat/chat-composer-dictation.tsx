import { use, useRef, useState } from "react";
import type { ReactElement } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { DictateIcon } from "@stll/ui/icons";

import type { ChatEditorController } from "@/components/chat-editor-provider";
import type { ComposerContextMenuProps } from "@/components/chat/composer-plus-menu";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { scheduleIdle } from "@/lib/platform/schedule-idle";

import { ChatDictationHandoff } from "./dictation-handoff";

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

const loadAvailability = async () => await import("./dictation-availability");

const WarmDictation = () => {
  const client = useQueryClient();
  useMountEffect(() =>
    scheduleIdle(() => {
      detached(
        loadAvailability().then(async ({ warmDictation }) =>
          warmDictation(client),
        ),
        "chat-composer-dictation.warm",
      );
    }),
  );
  return null;
};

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
  const ownsFocus = useRef(false);
  const handoff = use(ChatDictationHandoff);
  const [Session, setSession] = useState(
    () => handoff?.read(props.context?.threadRef)?.session,
  );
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
  const idle = (press: () => void) =>
    (!blank || isGenerating) && !loading ? (
      children
    ) : (
      <Button
        {...guideAnchor(
          GUIDE_ANCHORS.chatSend,
          guideAnchorsEnabled && !isGenerating,
        )}
        data-dictation-mic=""
        aria-label={t("chat.dictate")}
        disabled={props.disabled || loading}
        disabledReason={t("chat.dictate")}
        onClick={(event) => {
          ownsFocus.current = !!event.currentTarget
            .closest("[data-chat-composer]")
            ?.contains(document.activeElement);
          press();
        }}
        size="icon-round"
        type="button"
        variant="composer"
      >
        {!props.disabled && <WarmDictation />}
        <DictateIcon aria-hidden="true" className="size-3.5" />
      </Button>
    );
  return Session ? (
    <Session
      {...props}
      ownsFocus={ownsFocus}
      setFocus={(inside) => {
        ownsFocus.current = inside;
      }}
      idle={idle}
      done={() => setSession(undefined)}
    >
      {isGenerating && children}
    </Session>
  ) : (
    idle(() => detached(start(), "chat-composer-dictation.start"))
  );
};
