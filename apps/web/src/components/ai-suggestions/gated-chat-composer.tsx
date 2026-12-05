/**
 * What a reader without an account gets where the composer floats over a
 * document: a sign-in offer in the composer's place, not a bar that looks
 * typeable and cannot send. It carries no runtime, so nothing anonymous ever
 * reaches an AI endpoint, and it names the document so the offer says what
 * the account is for.
 */

// The offer floats over the document exactly as the live bar does, so the
// same integration stylesheet has to come with it: without it the reader
// reserves no trailing space and its last paragraphs sit under the offer. The
// live overlay imports it from its own module, and this chunk is the only
// other place a composer is mounted.
import "@/components/ai-suggestions/file-viewer-with-ai.css";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { CircleUserRoundIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useFileChatPlaceholder } from "@/components/ai-suggestions/file-chat-placeholder";
import type { FileChatPlaceholderSource } from "@/components/ai-suggestions/file-chat-placeholder";
import { useRequireAccount } from "@/components/auth/use-require-account";
import { DockedComposer } from "@/components/chat/docked-composer";

export const GatedChatComposer = (props: FileChatPlaceholderSource) => {
  const t = useTranslations();
  const ensureAccount = useRequireAccount();
  const { sourceLabel } = useFileChatPlaceholder(props);

  return (
    <DockedComposer
      bar={
        <ComposerFrame
          data-slot="gated-chat-sign-in"
          empty
          ring="none"
          stature="compact"
          surface="document"
          text={
            <TruncatedText className="text-foreground-muted">
              {sourceLabel === undefined ? (
                t("chat.signInToChat")
              ) : (
                <>
                  {t("chat.signInToChatAbout")}{" "}
                  <BidiText as="span" className="text-foreground-label">
                    {sourceLabel}
                  </BidiText>
                </>
              )}
            </TruncatedText>
          }
          trailing={
            <Button
              onClick={() => {
                ensureAccount();
              }}
              size="sm"
            >
              <CircleUserRoundIcon aria-hidden="true" className="size-3.5" />
              {t("session.signIn")}
            </Button>
          }
        />
      }
    />
  );
};
