import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { Alert, View } from "react-native";
import { useTranslations } from "use-intl";

import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_PARTICIPANT_ROLES,
  type ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";
import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { ContactMark } from "@stll/ui/contact-mark";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { SectionTitle } from "@/components/matter-team";
import { MemberChooser } from "@/components/member-chooser";
import { useSharedChatRefusalText } from "@/components/shared-chat-refusal";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { XIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import {
  changeChatThreadShares,
  type ChatThreadShareChange,
  type ChatThreadShares,
  isPrivateThread,
  readChatThreadShares,
  sharedChatRefusalOf,
} from "@/state/chat-thread-shares";
import { listMemberCandidates } from "@/state/matters";
import type { MemberCandidate } from "@/state/matters";
import { useUiColors } from "@/theme";

type SharesLoad = Promise<Result<ChatThreadShares, ApiError>>;

type ThreadScope = {
  readonly matterId: string | undefined;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

/**
 * Who can read one of the owner's chats, as the web's share dialog manages
 * it: a colleague added with what they may do (view the chat, or co-work and
 * send in it as themselves), everyone in the chat's matter at once, and the
 * people who have access, each of whose role changes or access ends here.
 */
export const ChatThreadShareSheet = (scope: ThreadScope) => {
  const loadShares = async () =>
    await readChatThreadShares({ fetch, ...scope });
  const [shares, setShares] = useState<SharesLoad>(loadShares);
  const [reloading, startReload] = useTransition();
  return (
    <Suspense fallback={<Loader />}>
      <LoadedShares
        {...scope}
        onChanged={() => {
          startReload(() => {
            setShares(loadShares());
          });
        }}
        reloading={reloading}
        shares={shares}
      />
    </Suspense>
  );
};

const LoadedShares = ({
  matterId,
  onChanged,
  reloading,
  shares,
  source,
  threadId,
}: ThreadScope & {
  onChanged: () => void;
  reloading: boolean;
  shares: SharesLoad;
}) => {
  const t = useTranslations("chat.share");
  const tLink = useTranslations("link");
  const tMatter = useTranslations("matterInfo");
  const tQueue = useTranslations("chat.queue");
  const refusalText = useSharedChatRefusalText();
  const changed = useChanged();
  const { end } = useSession();
  const loaded = use(shares);
  const [role, setRole] = useState<ChatThreadParticipantRole>(
    CHAT_THREAD_PARTICIPANT_ROLE.view,
  );
  const self = source.session()?.userId;
  const [candidates] = useState(async () => {
    const members = await listMemberCandidates({ fetch, source });
    return Result.isOk(members)
      ? Result.ok(members.value.filter(({ userId }) => userId !== self))
      : members;
  });
  const [writing, setWriting] = useState(false);
  const [query, setQuery] = useState("");
  const saving = writing || reloading;
  const [refusal, setRefusal] = useState<string>();

  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return <Text variant="error">{t("loadFailed")}</Text>;
  }
  const current = loaded.value;

  const apply = async (change: ChatThreadShareChange, invitee?: string) => {
    setWriting(true);
    setRefusal(undefined);
    const done = await changeChatThreadShares({
      change,
      fetch,
      matterId,
      source,
      threadId,
    });
    setWriting(false);
    if (Result.isError(done)) {
      if (done.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      const shared = sharedChatRefusalOf(done.error);
      setRefusal(
        shared === null ? tMatter("saveFailed") : refusalText(shared, invitee),
      );
      return;
    }
    // The list shows the chat as shared, or a reader's access as changed,
    // and the open chat reads who reads it again.
    changed("chats");
    changed("chatShares");
    onChanged();
  };

  /** The first share of a private chat is asked once: its past becomes readable. */
  const share = (
    change: ChatThreadShareChange,
    message: string,
    invitee?: string,
  ) => {
    if (!isPrivateThread(current)) {
      void apply(change, invitee);
      return;
    }
    Alert.alert(t("confirmTitle"), message, [
      { style: "cancel", text: tQueue("cancel") },
      {
        onPress: () => {
          void apply(change, invitee);
        },
        text: tLink("share"),
      },
    ]);
  };

  const add = (candidate: MemberCandidate) => {
    share(
      { type: "addMember", role, userId: candidate.userId },
      t("confirmMember", { name: candidate.name }),
      candidate.name,
    );
  };

  const shared = new Set(current.participants.map(({ userId }) => userId));

  return (
    <View className="gap-5">
      <Text variant="caption">{t("description")}</Text>
      <View className="gap-2">
        <SectionTitle title={t("newShareRole")} />
        <RolePicker
          disabled={saving}
          label={t("newShareRole")}
          onChange={setRole}
          role={role}
        />
      </View>
      <View className="gap-2">
        <SectionTitle title={t("addPerson")} />
        {matterId === undefined || current.matterShare !== null ? null : (
          <Button
            disabled={saving}
            onPress={() => {
              share({ type: "shareWithMatter", role }, t("confirmMatter"));
            }}
            variant="outline"
          >
            {t("shareWithMatter")}
          </Button>
        )}
        <Input
          accessibilityLabel={t("searchMembers")}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={SEARCH_QUERY_MAX_LENGTH}
          onChangeText={setQuery}
          placeholder={t("searchMembers")}
          type="search"
          value={query}
        />
        <Suspense fallback={<Loader />}>
          <MemberChooser
            chosen={new Set()}
            disabled={saving}
            load={candidates}
            locked={shared}
            onToggle={(candidate, choose) => {
              if (choose) {
                add(candidate);
              }
            }}
            query={query}
            self={self}
            source={source}
          />
        </Suspense>
      </View>
      {refusal === undefined ? null : (
        <Text accessibilityLiveRegion="polite" variant="error">
          {refusal}
        </Text>
      )}
      <View className="gap-2">
        <SectionTitle title={t("whoHasAccess")} />
        {isPrivateThread(current) ? (
          <Text variant="caption">{t("onlyYou")}</Text>
        ) : (
          <View className="border-border bg-card gap-3 rounded-xl border p-3">
            {current.matterShare === null ? null : (
              <AccessRow
                label={t("everyoneInMatter")}
                mark={null}
                onRemove={() => {
                  void apply({ type: "stopSharingWithMatter" });
                }}
                onRole={(next) => {
                  void apply({ type: "shareWithMatter", role: next });
                }}
                removeLabel={t("stopSharingWithMatter")}
                role={current.matterShare.role}
                roleLabel={t("roleForMatter")}
                saving={saving}
              />
            )}
            {current.participants.map((person) => (
              <AccessRow
                key={person.userId}
                label={person.name}
                mark={person.name}
                onRemove={() => {
                  void apply({ type: "removeMember", userId: person.userId });
                }}
                onRole={(next) => {
                  void apply({
                    type: "changeMemberRole",
                    role: next,
                    userId: person.userId,
                  });
                }}
                removeLabel={t("removeAccessFor", { name: person.name })}
                role={person.role}
                roleLabel={t("roleFor", { name: person.name })}
                saving={saving}
                subtitle={person.email}
              />
            ))}
          </View>
        )}
      </View>
      {saving ? <Loader size="sm" /> : null}
    </View>
  );
};

/** Viewer or Co-worker, side by side, with what the chosen one may do. */
const RolePicker = ({
  disabled,
  label,
  onChange,
  role,
}: {
  disabled: boolean;
  label: string;
  onChange: (role: ChatThreadParticipantRole) => void;
  role: ChatThreadParticipantRole;
}) => {
  const t = useTranslations("chat.share");
  const names = {
    view: t("roleView"),
    cowork: t("roleCowork"),
  } as const satisfies Record<ChatThreadParticipantRole, string>;
  const descriptions = {
    view: t("roleViewDescription"),
    cowork: t("roleCoworkDescription"),
  } as const satisfies Record<ChatThreadParticipantRole, string>;
  return (
    <View className="gap-1">
      <View
        accessibilityLabel={label}
        accessibilityRole="radiogroup"
        className="flex-row gap-2"
      >
        {CHAT_THREAD_PARTICIPANT_ROLES.map((option) => (
          <Button
            accessibilityRole="radio"
            accessibilityState={{ selected: option === role }}
            disabled={disabled}
            key={option}
            onPress={() => {
              onChange(option);
            }}
            size="sm"
            variant={option === role ? "default" : "outline"}
          >
            {names[option]}
          </Button>
        ))}
      </View>
      <Text variant="caption">{descriptions[role]}</Text>
    </View>
  );
};

/** One person, or the whole matter, who can read the chat. */
const AccessRow = ({
  label,
  mark,
  onRemove,
  onRole,
  removeLabel,
  role,
  roleLabel,
  saving,
  subtitle,
}: {
  label: string;
  /** The person's name for their mark; null for the matter. */
  mark: string | null;
  onRemove: () => void;
  onRole: (role: ChatThreadParticipantRole) => void;
  removeLabel: string;
  role: ChatThreadParticipantRole;
  roleLabel: string;
  saving: boolean;
  subtitle?: string;
}) => {
  const ui = useUiColors();
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-3">
        {mark === null ? null : <ContactMark name={mark} type="person" />}
        <View className="min-w-0 flex-1 gap-0.5">
          <Text numberOfLines={1} variant="rowTitle">
            {label}
          </Text>
          {subtitle === undefined ? null : (
            <Text numberOfLines={1} variant="caption">
              {subtitle}
            </Text>
          )}
        </View>
        <Button
          accessibilityLabel={removeLabel}
          disabled={saving}
          hitSlop={8}
          onPress={onRemove}
          size="icon-xs"
          variant="ghost"
        >
          <XIcon color={ui.mutedForeground} size={18} />
        </Button>
      </View>
      <RolePicker
        disabled={saving}
        label={roleLabel}
        onChange={(next) => {
          if (next !== role) {
            onRole(next);
          }
        }}
        role={role}
      />
    </View>
  );
};
