import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { Keyboard, View } from "react-native";
import { useTranslations } from "use-intl";

import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";
import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import { listRowMatches } from "@stll/api-contract/list-search";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { ShareMenu, ShareRow } from "@/components/chat-share-menu";
import { MatterTile } from "@/components/matter-tile";
import { useSharedChatRefusalText } from "@/components/shared-chat-refusal";
import { UserAvatar } from "@/components/user-avatar";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { LayersIcon, SearchIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import {
  audienceChanged,
  multipleMatters,
  sameName,
  type ShareAudience,
  type ShareChoice,
} from "@/state/chat-share-choice";
import {
  changeChatThreadShares,
  type ChatThreadShareChange,
  type ChatThreadShares,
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
  const chat = useTranslations("chat");
  const task = useTranslations("tasks");
  const ui = useUiColors();
  const tMatter = useTranslations("matterInfo");

  const refusalText = useSharedChatRefusalText();
  const changed = useChanged();
  const { end } = useSession();
  const loaded = use(shares);
  const [choice, setChoice] = useState<ShareChoice | null>(null);
  const [reviewed, setReviewed] = useState<ShareAudience>();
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
    return (
      <View className="gap-3">
        <Text variant="error">{t("loadFailed")}</Text>
        <Button variant="outline" disabled={saving} onPress={onChanged}>
          {chat("retry")}
        </Button>
      </View>
    );
  }
  const current = loaded.value;
  const audience = current.requiredMatters;
  const multiple = audience !== undefined && multipleMatters(audience);
  const primary = audience?.visible.find((item) => item.id === matterId);

  const apply = async (
    change: ChatThreadShareChange,
    invitee?: string,
    confirmed?: ShareAudience,
  ) => {
    setChoice(null);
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
    setReviewed(confirmed);
    setQuery("");
    changed("chats");
    changed("chatShares");
    onChanged();
  };

  const people = current.participants;
  const matterRole = current.matterShare?.role ?? null;
  const matterLabel = multiple ? t("everyoneInMatters") : t("everyoneInMatter");
  const roleName = (role: "view" | "cowork" | null) => {
    if (role === null) {
      return task("noAccess");
    }
    return role === CHAT_THREAD_PARTICIPANT_ROLE.view
      ? t("roleView")
      : t("roleCowork");
  };
  const showMatter = matterId !== undefined || current.matterShare !== null;
  const open = (next: ShareChoice) => {
    Keyboard.dismiss();
    setRefusal(undefined);
    setChoice(next);
  };
  return (
    <View className="gap-4">
      <View className="bg-secondary flex-row items-center gap-2 rounded-xl px-3">
        <SearchIcon color={ui.mutedForeground} size={18} />
        <Input
          unstyled
          className="min-h-11 flex-1"
          accessibilityLabel={t("addPeople")}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={SEARCH_QUERY_MAX_LENGTH}
          onChangeText={setQuery}
          placeholder={t("addPeople")}
          type="search"
          value={query}
        />
      </View>
      {refusal === undefined ? null : (
        <Text accessibilityLiveRegion="polite" variant="error">
          {refusal}
        </Text>
      )}
      {reviewed && !saving && audienceChanged(reviewed, audience) ? (
        <Text accessibilityLiveRegion="polite" variant="caption">
          {t("mattersChanged")}
        </Text>
      ) : null}
      <View>
        {!query.trim() && showMatter ? (
          <View className="-mx-3">
            <ShareRow
              title={matterLabel}
              mark={
                primary && !multiple ? (
                  <MatterTile matter={primary} />
                ) : (
                  <View className="size-7 items-center justify-center">
                    <LayersIcon size={20} color={ui.mutedForeground} />
                  </View>
                )
              }
              value={roleName(matterRole)}
              last={people.length === 0}
              disabled={saving}
              onPress={() => open({ type: "matter", role: matterRole })}
            />
          </View>
        ) : null}
        {query.trim() || people.length > 0 ? (
          <Suspense fallback={<Loader />}>
            <SharePeople
              load={candidates}
              people={people}
              query={query.trim()}
              saving={saving}
              source={source}
              onChoose={open}
            />
          </Suspense>
        ) : null}
      </View>
      {saving ? <Loader size="sm" /> : null}
      {choice === null ? null : (
        <ShareMenu
          choice={choice}
          matterLabel={matterLabel}
          onChoice={setChoice}
          onApply={apply}
          source={source}
          matterId={matterId}
          threadId={threadId}
        />
      )}
    </View>
  );
};

const SharePeople = ({
  load,
  people,
  query,
  saving,
  source,
  onChoose,
}: {
  load: Promise<Result<MemberCandidate[], ApiError>>;
  people: ChatThreadShares["participants"];
  query: string;
  saving: boolean;
  source: AccessTokenSource;
  onChoose: (choice: ShareChoice) => void;
}) => {
  const t = useTranslations("matters");
  const access = useTranslations("chat.share");
  const search = useTranslations("search");
  const { end } = useSession();
  const result = use(load);
  if (Result.isError(result)) {
    if (result.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    if (query) {
      return <Text variant="error">{t("teamFailed")}</Text>;
    }
  }
  const present = new Map(people.map((person) => [person.userId, person]));

  // A colleague with the same name may not have access to this chat.
  const directory = Result.isOk(result) ? result.value : people;
  const shown = query
    ? directory.filter((person) =>
        listRowMatches([person.name, person.email], query),
      )
    : people;
  if (!shown.length) {
    return <Text variant="caption">{search("noResultsTitle")}</Text>;
  }
  return (
    <View className="-mx-3">
      {shown.map((person, i) => {
        const existing = present.get(person.userId);
        const role = existing?.role;
        const showEmail =
          Result.isError(result) ||
          sameName(directory, person) ||
          sameName(people, person);
        return (
          <ShareRow
            key={person.userId}
            title={person.name}
            mark={
              <UserAvatar
                user={{
                  ...person,
                  image: "image" in person ? (person.image ?? null) : null,
                }}
              />
            }
            subtitle={showEmail ? person.email : undefined}
            disabled={saving}
            last={i === shown.length - 1}
            value={role && access(role === "view" ? "roleView" : "roleCowork")}
            onPress={() =>
              onChoose(
                existing
                  ? {
                      type: "person",
                      person: existing,
                      role: existing.role,
                      showEmail,
                    }
                  : {
                      type: "add",
                      person,
                      role: CHAT_THREAD_PARTICIPANT_ROLE.view,
                      showEmail,
                    },
              )
            }
          />
        );
      })}
    </View>
  );
};
