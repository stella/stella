import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { TruncatedText } from "@stll/ui/truncated-text";

import { userMessageFallbackText } from "@/components/chat/chat-thread-messages.logic";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";
import Tooltip from "@/components/tooltip";
import { useStickToBottomContext } from "@/hooks/use-stick-to-bottom";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { getLangDir, selectLang, useI18nStore } from "@/i18n/i18n-store";
import { dedupeById } from "@/lib/dedupe-by-id";
import { buildChatTurnNavigationItems } from "@/routes/_protected.chat/-components/chat-turn-navigator.logic";

type ChatTurnNavigatorProps = {
  messages: PersistedChatMessage[];
  hasOlder: boolean;
};

export const ChatTurnNavigator = ({
  messages,
  hasOlder,
}: ChatTurnNavigatorProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const format = useFormatter();
  const lang = useI18nStore(selectLang);
  const { scrollElementRef } = useStickToBottomContext();
  const navigationItems = buildChatTurnNavigationItems({
    limit: 40,
    locale,
    messages: dedupeById(messages),
    toUserPlainText: userMessageFallbackText,
  });

  const [active, setActive] = useState<string>();
  const nav = useRef<HTMLElement>(null);
  const last = navigationItems.at(-1)?.id;
  // Paging can prepend questions without changing the last 40 links.
  // Refresh the section snapshot on membership changes, not streamed text.
  const questionIds = messages
    .filter(({ role }) => role === "user")
    .map(({ id }) => id)
    .join(" ");
  useExternalSyncEffect(() => {
    const viewport = scrollElementRef.current;
    const list = nav.current;
    if (!questionIds || !viewport || !list) {
      return undefined;
    }
    const turns = [
      ...viewport.querySelectorAll<HTMLElement>("[data-chat-turn-id]"),
    ];
    const buttons = new Map(
      Array.from(
        list.querySelectorAll<HTMLElement>("[data-turn-link]"),
        (button) => [button.dataset["turnLink"], button] as const,
      ),
    );
    let previous: string | undefined;
    const update = () => {
      if (!list.clientHeight) {
        return;
      }
      const top =
        viewport.getBoundingClientRect().top +
        Math.min(64, viewport.clientHeight * 0.1);
      const atEnd =
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 3;
      const current = atEnd
        ? last
        : turns.find((turn) => turn.getBoundingClientRect().bottom > top)
            ?.dataset["chatTurnId"];
      if (current === previous) {
        return;
      }
      previous = current;
      setActive(current);
      const button = buttons.get(current);
      if (!button) {
        return;
      }
      if (button.offsetTop < list.scrollTop) {
        list.scrollTop = button.offsetTop;
      }
      if (
        button.offsetTop + button.offsetHeight >
        list.scrollTop + list.clientHeight
      ) {
        list.scrollTop =
          button.offsetTop + button.offsetHeight - list.clientHeight;
      }
    };
    viewport.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(() => {
      previous = undefined;
      update();
    });
    observer.observe(viewport);
    observer.observe(list);
    return () => {
      viewport.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [last, navigationItems.length, questionIds, scrollElementRef]);

  if (navigationItems.length < 2) {
    return null;
  }

  const scrollToTurn = (turnId: string) => {
    const container = scrollElementRef.current;
    if (!container) {
      return;
    }

    const turn = [
      ...container.querySelectorAll<HTMLElement>("[data-chat-turn-id]"),
    ].find((candidate) => candidate.dataset["chatTurnId"] === turnId);
    if (!turn) {
      return;
    }

    container.scrollTo({
      behavior: "smooth",
      top:
        container.scrollTop +
        turn.getBoundingClientRect().top -
        container.getBoundingClientRect().top,
    });
  };

  return (
    <nav
      ref={nav}
      aria-label={t("chat.questionsInChat")}
      aria-live="off"
      className="absolute inset-s-4 top-5 z-20 hidden max-h-[calc(100%-2.5rem)] flex-col overflow-y-auto overscroll-contain @min-[920px]:flex @min-[1140px]:w-40 @min-[1260px]:w-52"
    >
      {navigationItems.map((item) => {
        const userPreview =
          item.userPreview ??
          (item.userAttachmentCount > 0
            ? t("chat.queuedAttachmentCount", {
                count: item.userAttachmentCount,
              })
            : t("chat.noPromptPresetOnly"));

        // An older page can prepend questions. Until the first is loaded
        // there is no absolute number to announce.
        const number = hasOlder
          ? null
          : format.number(item.questionNumber, { useGrouping: false });
        return (
          <Tooltip
            align="center"
            className="w-[min(36rem,calc(100vw-8rem))] max-w-none text-wrap"
            content={
              <div className="px-2 py-2">
                <TruncatedText
                  className="text-sm font-medium"
                  dir="auto"
                  hint={false}
                  render={<p />}
                >
                  {userPreview}
                </TruncatedText>
                {item.assistantPreview && (
                  <TruncatedText
                    className="text-muted-foreground mt-1 text-sm leading-5"
                    dir="auto"
                    hint={false}
                    lines={2}
                    render={<p />}
                  >
                    {item.assistantPreview}
                  </TruncatedText>
                )}
              </div>
            }
            key={item.id}
            render={
              <Button
                aria-label={
                  number === null
                    ? `${t("chat.jumpToMessage")} ${userPreview}`
                    : t("chat.questionAt", { number, preview: userPreview })
                }
                aria-current={
                  (active ?? last) === item.id ? "location" : undefined
                }
                data-turn-link={item.id}
                className="group relative flex min-h-11 w-11 shrink-0 items-center justify-start @min-[1140px]:w-full"
                onClick={() => scrollToTurn(item.id)}
                variant="plain"
              />
            }
            side={getLangDir(lang) === "rtl" ? "left" : "right"}
          >
            {number === null ? (
              <>
                <span
                  aria-hidden="true"
                  className="bg-muted-foreground/35 group-aria-[current=location]:bg-foreground h-0.5 w-7 rounded-full @min-[1140px]:hidden"
                />
                <span
                  aria-hidden="true"
                  className="bg-foreground absolute h-0.5 w-10 rounded-full opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100 @min-[1140px]:hidden"
                />
              </>
            ) : (
              <span
                aria-hidden="true"
                className="text-muted-foreground group-aria-[current=location]:bg-muted group-aria-[current=location]:text-foreground group-hover:text-foreground group-focus-visible:text-foreground me-2 inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-md px-1 text-sm tabular-nums group-aria-[current=location]:font-semibold"
              >
                {number}
              </span>
            )}
            <span className="hidden min-w-0 @min-[1140px]:block">
              <TruncatedText
                className="text-muted-foreground group-aria-[current=location]:text-foreground group-hover:text-foreground group-focus-visible:text-foreground my-2 text-start text-sm leading-5 group-aria-[current=location]:font-semibold"
                hint={false}
                lines={2}
              >
                {userPreview}
              </TruncatedText>
            </span>
          </Tooltip>
        );
      })}
    </nav>
  );
};
