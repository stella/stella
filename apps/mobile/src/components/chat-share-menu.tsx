import { type ReactNode, Suspense, use, useState } from "react";

import { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { CHAT_THREAD_PARTICIPANT_ROLES } from "@stll/api-contract/chat-thread-shares";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { ChoiceIcon } from "@/components/direction-icons";
import { MatterTile } from "@/components/matter-tile";
import { PickerCard, PickerRow } from "@/components/picker-row";
import { useTextStart } from "@/components/use-text-start";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { CheckIcon } from "@/icons.gen";
import {
  chooseRole,
  confirmationMessage,
  confirmShare,
  type ShareAudience,
  type ShareChoice,
} from "@/state/chat-share-choice";
import {
  type ChatThreadShareChange,
  readChatThreadShares,
} from "@/state/chat-thread-shares";
import { useUiColors } from "@/theme";

type Scope = {
  source: AccessTokenSource;
  matterId: string | undefined;
  threadId: string;
};
type ShareMenuProps = Scope & {
  choice: ShareChoice;
  matterLabel: string;
  onChoice: (choice: ShareChoice | null) => void;
  onApply: (
    change: ChatThreadShareChange,
    name?: string,
    confirmed?: ShareAudience,
  ) => Promise<void>;
};

export const ShareMenu = ({
  choice,
  matterLabel,
  onChoice,
  onApply,
  ...scope
}: ShareMenuProps) => {
  const t = useTranslations("chat.share");
  const link = useTranslations("link");
  const tabs = useTranslations("tabs");
  const ui = useUiColors();
  const tabTitle = choice.type === "confirm" ? t("confirmTitle") : matterLabel;
  const title = "person" in choice ? choice.person.name : tabTitle;
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) {
          onChoice(null);
        }
      }}
    >
      <SheetPopup>
        <SheetPanel>
          <SheetHeader>
            <SheetTitle className="flex-1">{title}</SheetTitle>
            <SheetClose>{tabs("close")}</SheetClose>
          </SheetHeader>
          {"person" in choice && choice.showEmail ? (
            <Text variant="caption">{choice.person.email}</Text>
          ) : null}
          {choice.type === "confirm" ? (
            <ConfirmMatter {...scope} choice={choice} onApply={onApply} />
          ) : (
            <>
              <View accessibilityLabel={title} accessibilityRole="radiogroup">
                <PickerCard>
                  {CHAT_THREAD_PARTICIPANT_ROLES.map((role, index, roles) => (
                    <PickerRow
                      key={role}
                      last={index === roles.length - 1}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: choice.role === role }}
                      onPress={() => {
                        const action = chooseRole(choice, role);
                        if ("change" in action) {
                          void onApply(action.change);
                        } else {
                          onChoice("next" in action ? action.next : null);
                        }
                      }}
                    >
                      <View className="flex-1 gap-1">
                        <Text variant="rowTitle">
                          {role === "view" ? t("roleView") : t("roleCowork")}
                        </Text>
                        <Text variant="caption">
                          {role === "view"
                            ? t("roleViewDescription")
                            : t("roleCoworkDescription")}
                        </Text>
                      </View>
                      {choice.role === role ? (
                        <CheckIcon color={ui.foreground} size={20} />
                      ) : null}
                    </PickerRow>
                  ))}
                </PickerCard>
              </View>
              {choice.type === "add" ? (
                <>
                  <Text variant="caption">
                    {t("confirmMember", { name: choice.person.name })}
                  </Text>
                  <Button
                    onPress={() => {
                      void onApply(confirmShare(choice), choice.person.name);
                    }}
                  >
                    {link("share")}
                  </Button>
                </>
              ) : null}
              {choice.type !== "add" && choice.role !== null ? (
                <Button
                  variant="ghost"
                  size="row"
                  accessibilityLabel={
                    choice.type === "matter"
                      ? [matterLabel, t("removeAccess")].join(", ")
                      : t("removeAccessFor", { name: choice.person.name })
                  }
                  onPress={() => {
                    void onApply(
                      choice.type === "matter"
                        ? { type: "stopSharingWithMatter" }
                        : {
                            type: "removeMember",
                            userId: choice.person.userId,
                          },
                    );
                  }}
                >
                  <Text variant="error">{t("removeAccess")}</Text>
                </Button>
              ) : null}
            </>
          )}
        </SheetPanel>
      </SheetPopup>
    </Sheet>
  );
};

export const ShareRow = ({
  mark,
  title,
  subtitle,
  value,
  last,
  disabled,
  onPress,
}: {
  mark: ReactNode;
  title: string;
  subtitle?: string | undefined;
  value?: string | undefined;
  last: boolean;
  disabled: boolean;
  onPress: () => void;
}) => {
  const ui = useUiColors();
  return (
    <PickerRow last={last} disabled={disabled} onPress={onPress}>
      <View aria-hidden>{mark}</View>
      <View className="flex-1 flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 grow basis-36">
          <Text variant="rowTitle">{title}</Text>
          {subtitle ? <Text variant="caption">{subtitle}</Text> : null}
        </View>
        {value ? (
          <View className="max-w-full flex-row items-center gap-1">
            <Text className="shrink" variant="label">
              {value}
            </Text>
            <ChoiceIcon color={ui.mutedForeground} size={16} />
          </View>
        ) : null}
      </View>
    </PickerRow>
  );
};

// Read again for every confirmation. Earlier messages may draw on matters
// beyond the chat's current pins.
const readAudience = async ({ matterId, threadId, source }: Scope) =>
  await readChatThreadShares({ fetch, source, threadId, matterId });

type ConfirmProps = Scope &
  Pick<ShareMenuProps, "onApply"> & {
    choice: Extract<ShareChoice, { type: "confirm" }>;
  };
const ConfirmMatter = (props: ConfirmProps) => {
  const [load, reload] = useState(async () => await readAudience(props));
  return (
    <Suspense fallback={<Loader />}>
      <Audience
        {...props}
        load={load}
        retry={() => reload(readAudience(props))}
      />
    </Suspense>
  );
};
const Audience = ({
  choice,
  source,
  onApply,
  load,
  retry,
}: ConfirmProps & {
  load: ReturnType<typeof readAudience>;
  retry: () => void;
}) => {
  const t = useTranslations("chat.share");
  const chat = useTranslations("chat");
  const link = useTranslations("link");
  const { end } = useSession();
  const textAlign = useTextStart();
  const result = use(load);
  if (Result.isError(result)) {
    if (result.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return (
      <>
        <Text variant="error">{t("mattersFailed")}</Text>
        <Button variant="outline" onPress={retry}>
          {chat("retry")}
        </Button>
      </>
    );
  }
  // Older servers omit the list. Only a successful read can use the general confirmation.
  const audience = result.value.requiredMatters;
  return (
    <>
      <View className="gap-1">
        {audience?.visible.map((matter) => (
          <View key={matter.id} className="flex-row items-center gap-3 py-1">
            <View aria-hidden>
              <MatterTile matter={matter} />
            </View>
            <Text className="flex-1" style={{ textAlign }} variant="rowTitle">
              {matter.name}
            </Text>
          </View>
        ))}
      </View>
      {audience && audience.unavailableCount > 0 ? (
        <Text>
          {t("unavailableMatters", { count: audience.unavailableCount })}
        </Text>
      ) : null}
      <Text>{t(confirmationMessage(choice.role, audience))}</Text>
      <Button
        onPress={() => {
          void onApply(confirmShare(choice), undefined, audience);
        }}
      >
        {link("share")}
      </Button>
    </>
  );
};
