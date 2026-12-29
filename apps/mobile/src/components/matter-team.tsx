import { startTransition, Suspense, use, useState } from "react";

import { Result } from "better-result";
import { Alert, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Separator } from "@stll/ui/separator";
import { Text } from "@stll/ui/text";

import { DetailFieldRow } from "@/components/detail-field-row";
import { MemberChooser } from "@/components/member-chooser";
import { useMatterWrite } from "@/components/use-matter-write";
import { useTextStart } from "@/components/use-text-start";
import { UserAvatar } from "@/components/user-avatar";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { CheckIcon, PlusIcon, XIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import {
  addMatterMember,
  removeMatterMember,
  updateMatter,
} from "@/state/matter-detail";
import { listMemberCandidates } from "@/state/matters";
import type { MemberCandidate } from "@/state/matters";
import { listMatterMembers } from "@/state/tasks";
import type { MatterMember } from "@/state/tasks";
import { useUiColors } from "@/theme";

type MembersLoad = Promise<Result<MatterMember[], ApiError>>;

/**
 * Who works on a matter, as the web's matter info manages it: its lead,
 * chosen among its members, and its members, each of whom can be taken off
 * while another remains, with anyone of the organization to add.
 */
export const MatterTeam = ({
  disabled,
  numberField,
  leadUserId,
  matterId,
  onChanged,
  source,
}: {
  /** An archived matter shows its team without changing it. */
  disabled: boolean;
  numberField: React.ReactNode;
  leadUserId: string | null;
  matterId: string;
  /** Called after a change the matter's own details reflect, such as its lead. */
  onChanged: () => void;
  source: AccessTokenSource;
}) => {
  const loadMembers = async () =>
    await listMatterMembers({ fetch, matterId, source });
  const [members, setMembers] = useState<MembersLoad>(loadMembers);

  const mutation = useMatterWrite(source);
  const updated = () => {
    startTransition(() => setMembers(loadMembers()));
    onChanged();
  };
  const shared = {
    disabled,
    matterId,
    members,
    onChanged: updated,
    source,
    mutation,
  };
  return (
    <View className="gap-5">
      <View>
        <Suspense fallback={<Loader />}>
          <TeamLead {...shared} leadUserId={leadUserId} />
        </Suspense>
        {numberField}
      </View>
      <Suspense fallback={null}>
        <LoadedTeam {...shared} />
      </Suspense>
    </View>
  );
};
type TeamProps = {
  disabled: boolean;
  matterId: string;
  members: MembersLoad;
  onChanged: () => void;
  source: AccessTokenSource;
  mutation: ReturnType<typeof useMatterWrite>;
};

const MemberAvatar = ({ member }: { member: MatterMember }) => (
  <View aria-hidden>
    <UserAvatar
      user={
        member.user
          ? { name: member.user.name ?? null, email: null, image: null }
          : null
      }
    />
  </View>
);

const useMemberName = (source: AccessTokenSource) => {
  const t = useTranslations("matterInfo");
  const self = source.session()?.userId;
  return (member: MatterMember) =>
    member.userId === self ? t("you") : (member.user?.name ?? t("someone"));
};

const TeamLead = ({
  disabled,
  leadUserId,
  matterId,
  members,
  onChanged,
  source,
  mutation,
}: TeamProps & { leadUserId: string | null }) => {
  const t = useTranslations("matterInfo");
  const ui = useUiColors();
  const nameOf = useMemberName(source);
  const textAlign = useTextStart();
  const { saving, write } = mutation;
  const [choosingLead, setChoosingLead] = useState(false);
  const result = use(members);
  if (Result.isError(result)) {
    return null;
  }
  const team = result.value;
  const lead = team.find((member) => member.userId === leadUserId);
  // A lead whose account is gone still leads the matter, unnamed.
  let leadName = t("noLead");
  if (lead !== undefined) {
    leadName = nameOf(lead);
  } else if (leadUserId !== null) {
    leadName = t("someone");
  }
  const leadChoices: readonly {
    userId: string | null;
    name: string;
    member?: MatterMember;
  }[] = [
    { userId: null, name: t("noLead") },
    ...team.map((member) => ({
      member,
      userId: member.userId,
      name: nameOf(member),
    })),
  ];
  const busy = disabled || saving;

  const chooseLead = (userId: string | null) => {
    setChoosingLead(false);
    if (userId === leadUserId) {
      return;
    }
    write(
      async () =>
        await updateMatter({
          change: { type: "leadUserId", value: userId },
          fetch,
          matterId,
          source,
        }),
      onChanged,
    );
  };

  return (
    <View className="border-border border-b">
      <DetailFieldRow
        label={t("lead")}
        value={leadName}
        empty={leadUserId === null}
        disabled={busy}
        onPress={() => setChoosingLead((open) => !open)}
        expanded={choosingLead}
      />
      {choosingLead
        ? leadChoices.map((choice) => (
            <Button
              accessibilityRole="radio"
              accessibilityState={{
                selected: choice.userId === leadUserId,
              }}
              disabled={busy}
              key={choice.userId ?? "none"}
              onPress={() => {
                chooseLead(choice.userId);
              }}
              size="row"
              className="px-0"
              variant="ghost"
            >
              <Separator className="absolute inset-x-0 top-0" />
              <View className="flex-1 flex-row items-center gap-3">
                {choice.member ? <MemberAvatar member={choice.member} /> : null}
                <Text
                  style={{ textAlign }}
                  className={
                    choice.member ? "flex-1" : "text-muted-foreground flex-1"
                  }
                  variant="rowTitle"
                >
                  {choice.name}
                </Text>
                {choice.userId === leadUserId ? (
                  <CheckIcon color={ui.foreground} size={18} />
                ) : null}
              </View>
            </Button>
          ))
        : null}
    </View>
  );
};

const LoadedTeam = ({
  disabled,
  matterId,
  members,
  onChanged,
  source,
  mutation,
}: TeamProps) => {
  const nameOf = useMemberName(source);
  const textAlign = useTextStart();
  const t = useTranslations("matterInfo");
  const ui = useUiColors();
  const { end } = useSession();
  const { failure, failureRow, saving, write } = mutation;
  const [candidates, setCandidates] = useState<Promise<
    Result<MemberCandidate[], ApiError>
  > | null>(null);
  const loaded = use(members);
  const self = source.session()?.userId;

  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return <Text variant="error">{t("membersFailed")}</Text>;
  }
  const team = loaded.value;
  const busy = disabled || saving;
  // The organization's people load the first time the list opens.
  const toggleCandidates = () => {
    if (candidates !== null) {
      setCandidates(null);
      return;
    }
    setCandidates(listMemberCandidates({ fetch, source }));
  };

  const remove = (member: MatterMember) => {
    Alert.alert(
      t("removeMember"),
      t("removeMemberMessage", { name: nameOf(member) }),
      [
        { style: "cancel", text: t("cancel") },
        {
          onPress: () => {
            write(
              async () =>
                await removeMatterMember({
                  fetch,
                  matterId,
                  source,
                  userId: member.userId,
                }),
              onChanged,
              member.userId,
            );
          },
          style: "destructive",
          text: t("remove"),
        },
      ],
    );
  };

  const add = (candidate: MemberCandidate) => {
    write(
      async () =>
        await addMatterMember({
          fetch,
          matterId,
          source,
          userId: candidate.userId,
        }),
      onChanged,
    );
  };

  return (
    <View className="gap-2">
      <View className="flex-row items-center justify-between">
        <Text variant="rowTitle">{t("members")}</Text>
        {disabled ? null : (
          <Button
            className="min-h-11 min-w-11 items-end justify-center"
            variant="plain"
            disabled={busy}
            onPress={toggleCandidates}
            accessibilityLabel={
              candidates === null ? t("addMember") : t("done")
            }
          >
            {candidates === null ? (
              <PlusIcon size={19} color={ui.mutedForeground} />
            ) : (
              t("done")
            )}
          </Button>
        )}
      </View>
      {failureRow === null ? (
        <WriteFailureNotice failure={failure} message={t("saveFailed")} />
      ) : null}
      {candidates === null ? null : (
        <Suspense fallback={<Loader />}>
          <MemberChooser
            chosen={new Set()}
            disabled={busy}
            load={candidates}
            locked={new Set(team.map((member) => member.userId))}
            onToggle={(candidate, choose) => {
              if (choose) {
                add(candidate);
              }
            }}
            self={self}
            source={source}
          />
        </Suspense>
      )}
      <View>
        {team.map((member, index) => (
          <View key={member.userId}>
            <View
              className={`min-h-11 flex-row items-center gap-3 py-2 ${
                index === team.length - 1 ? "" : "border-border border-b"
              }`}
            >
              <MemberAvatar member={member} />
              <Text style={{ textAlign }} className="flex-1" variant="rowTitle">
                {nameOf(member)}
              </Text>
              {disabled || team.length < 2 ? null : (
                <Button
                  accessibilityLabel={t("removeMember")}
                  accessibilityValue={{ text: nameOf(member) }}
                  disabled={busy}
                  onPress={() => {
                    remove(member);
                  }}
                  className="size-11 items-end justify-center"
                  variant="plain"
                >
                  <XIcon color={ui.mutedForeground} size={18} />
                </Button>
              )}
            </View>
            {failureRow === member.userId ? (
              <WriteFailureNotice failure={failure} message={t("saveFailed")} />
            ) : null}
          </View>
        ))}
      </View>
    </View>
  );
};

/** The small capitals over a group of rows. */
export const SectionTitle = ({ title }: { title: string }) => (
  <View className="px-1">
    <Text variant="section">{title}</Text>
  </View>
);
