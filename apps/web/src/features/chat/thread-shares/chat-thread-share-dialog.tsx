import { useState } from "react";
import type { ReactNode } from "react";

import { type QueryObserverResult, useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_PARTICIPANT_ROLES,
  type ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";
import { Button } from "@stll/ui/button";
import { CONTROL_SIZE, type ControlSize } from "@stll/ui/control-size";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Skeleton } from "@stll/ui/skeleton";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import { MEMBER_CHOICE, MemberCombobox } from "@/components/member-combobox";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { UserIdentity } from "@/components/user-avatar";
import { MATTER_INFO_ICON_SLOT_CLASS } from "@/components/workspaces/matter-info-layout";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  isPrivateThread,
  refusedMatterNames,
  type ShareAccessRow,
  shareAccessRows,
  shareCandidates,
} from "@/features/chat/thread-shares/thread-share-dialog.logic";
import {
  type ChatThreadShares,
  chatThreadSharesOptions,
} from "@/features/chat/thread-shares/thread-shares-options";
import {
  type ChatThreadShareChange,
  useChangeChatThreadShares,
} from "@/features/chat/thread-shares/thread-shares-queries";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";

type ChatThreadShareDialogProps = {
  threadRef: ChatThreadRef;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A `DialogTrigger`, when the dialog opens from a button of its own. */
  children?: ReactNode;
};

/**
 * Shares one of the reader's own chats with named colleagues or, for a
 * matter's chat, with everyone in the matter. Whom it is shared with is read
 * only while the dialog is open: the popup unmounts its body when closed.
 */
export const ChatThreadShareDialog = ({
  threadRef,
  open,
  onOpenChange,
  children,
}: ChatThreadShareDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {children}
    <DialogPopup>
      <ChatThreadShareDialogBody
        key={threadRef.threadId}
        threadRef={threadRef}
        open={open}
      />
    </DialogPopup>
  </Dialog>
);

/** A first share waiting for the owner to confirm it. */
type PendingFirstShare =
  | {
      type: "member";
      userId: string;
      name: string;
      role: ChatThreadParticipantRole;
    }
  | { type: "matter"; role: ChatThreadParticipantRole };

const MemberConfirmation = ({
  busy,
  pendingFirstShare,
  onBack,
  onConfirm,
}: {
  busy: boolean;
  pendingFirstShare: Extract<PendingFirstShare, { type: "member" }>;
  onBack: () => void;
  onConfirm: () => void;
}) => {
  const t = useTranslations();
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("chat.share.confirmTitle")}</DialogTitle>
        <DialogDescription>
          {t(
            pendingFirstShare.role === "cowork"
              ? "chat.share.confirmMemberCowork"
              : "chat.share.confirmMember",
            { name: pendingFirstShare.name },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={busy}
              disabledReason={t("chat.share.sharing")}
              onClick={onBack}
              variant="outline"
            >
              {t("common.back")}
            </Button>
          }
          main={
            <Button loading={busy} onClick={onConfirm}>
              {t("chat.share.action")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};

const ChatThreadShareDialogBody = ({
  threadRef,
  open,
}: {
  open: boolean;
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const user = useAuthenticatedUser();
  const organizationView = queryView(
    useQuery(organizationOptions(user.activeOrganizationId)),
  );
  const sharesQuery = useQuery({
    ...chatThreadSharesOptions({
      activeOrganizationId: user.activeOrganizationId,
      threadRef,
    }),
    retry: false,
  });
  const sharesView = queryView(sharesQuery);
  const candidates = shareCandidates({
    organization: organizationView,
    shares: sharesView,
    ownerUserId: user.id,
  });
  const changeShares = useChangeChatThreadShares({
    activeOrganizationId: user.activeOrganizationId,
    threadRef,
  });
  const submitOnce = useSingleFlight();
  const busy = changeShares.isPending || submitOnce.pending;
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [pendingFirstShare, setPendingFirstShare] =
    useState<PendingFirstShare | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  // What the next share lets its colleague do; each share keeps its own.
  const [newShareRole, setNewShareRole] = useState<ChatThreadParticipantRole>(
    CHAT_THREAD_PARTICIPANT_ROLE.view,
  );

  const shares = sharesView.type === "items" ? sharesView.items : null;
  const organizationMembers =
    organizationView.type === "items" ? organizationView.items.members : [];
  const isMatterChat = threadRef.scope === "workspace";

  const share = (change: PendingFirstShare) => {
    const request: ChatThreadShareChange =
      change.type === "member"
        ? { type: "addMember", userId: change.userId, role: change.role }
        : { type: "shareWithMatter", role: change.role };
    detached(
      submitOnce.runSettled((settled) => {
        changeShares.mutate(request, {
          onSettled: settled,
          onSuccess: () => {
            setPendingFirstShare(null);
            setSelectedUserId(null);
            setRefusal(null);
            stellaToast.add({
              title:
                change.type === "member"
                  ? t("chat.share.sharedWithPerson", { name: change.name })
                  : t("chat.share.sharedWithMatter"),
              type: "success",
            });
          },
          onError: (error) => {
            setPendingFirstShare(null);
            // The refusal names the matters the colleague cannot open; the
            // sentence names them and the colleague, in the reader's words.
            const matters = refusedMatterNames(error);
            setRefusal(
              matters !== null && change.type === "member"
                ? t("chat.share.refusalLacksMatterAccess", {
                    name: change.name,
                    matters: format.list(matters),
                  })
                : userErrorFromThrown(error, t("errors.actionFailed")),
            );
          },
        });
      }),
      "chat-thread-share-dialog.share",
    );
  };

  const { checkMatter, confirmation, checking } = useMatterConfirmation({
    open,
    threadRef,
    busy,
    refetch: sharesQuery.refetch,
    share,
    setPendingFirstShare,
    setRefusal,
  });

  // The first share of a thread only its owner has seen asks once; so does a
  // share made before the list has said whether it is the first.
  const requestShare = (
    change: Extract<PendingFirstShare, { type: "member" }>,
  ) => {
    setRefusal(null);
    if (shares === null || isPrivateThread(shares)) {
      setPendingFirstShare(change);
      return;
    }
    share(change);
  };

  const addSelectedMember = () => {
    if (selectedUserId === null || candidates.type !== "items") {
      return;
    }
    const member = candidates.members.find(
      ({ userId }) => userId === selectedUserId,
    );
    if (member === undefined) {
      return;
    }
    requestShare({
      type: "member",
      userId: member.userId,
      name:
        member.email !== null &&
        organizationMembers.filter((person) => person.user.name === member.name)
          .length > 1
          ? `${member.name} (${member.email})`
          : member.name,
      role: newShareRole,
    });
  };

  // A role change is refused in place, like a share: a chat that runs on a
  // computer is shared to view only.
  const changeRole = (row: ShareAccessRow, role: ChatThreadParticipantRole) => {
    setRefusal(null);
    if (row.type !== "member") {
      return;
    }
    changeShares.mutate(
      { type: "changeMemberRole", userId: row.userId, role },
      {
        onError: (error) => {
          setRefusal(userErrorFromThrown(error, t("errors.actionFailed")));
        },
      },
    );
  };

  const removeAccess = (row: ShareAccessRow) => {
    setRefusal(null);
    changeShares.mutate(
      row.type === "member"
        ? { type: "removeMember", userId: row.userId }
        : { type: "stopSharingWithMatter" },
      {
        onSuccess: () => {
          stellaToast.add({
            title: t("chat.share.accessRemoved"),
            type: "success",
          });
        },
        onError: (error) => {
          notifyUserError(error, t("errors.actionFailed"));
        },
      },
    );
  };

  if (pendingFirstShare?.type === "matter") {
    return (
      <MatterConfirmation
        state={confirmation}
        busy={busy || checking}
        role={pendingFirstShare.role}
        onBack={() => setPendingFirstShare(null)}
        onConfirm={() => checkMatter(pendingFirstShare.role, confirmation)}
      />
    );
  }
  if (pendingFirstShare !== null) {
    return (
      <MemberConfirmation
        busy={busy}
        pendingFirstShare={pendingFirstShare}
        onBack={() => setPendingFirstShare(null)}
        onConfirm={() => share(pendingFirstShare)}
      />
    );
  }

  const inviteControlSize = CONTROL_SIZE.default;
  const picker = (() => {
    switch (candidates.type) {
      case "pending":
      case "error":
        return null;
      case "empty":
        return (
          <p className="text-muted-foreground text-sm">
            {t("workspaces.members.noOneLeftToAdd")}
          </p>
        );
      case "items":
        return (
          <MemberCombobox
            disabled={busy}
            size={inviteControlSize}
            autoFocus
            choice={{ type: MEMBER_CHOICE.member }}
            label={t("chat.share.addPeople")}
            members={candidates.members}
            onSubmit={addSelectedMember}
            onValueChange={(userId) => {
              setRefusal(null);
              setSelectedUserId(userId);
            }}
            placeholder={t("chat.share.addPeople")}
            unavailable={{
              userIds: candidates.sharedUserIds,
              reason: t("chat.share.alreadyHasAccess"),
            }}
            value={selectedUserId}
          />
        );
      default:
        candidates satisfies never;
        return panic("Unhandled share candidates state");
    }
  })();

  return (
    <>
      <DialogFormState
        dirty={selectedUserId !== null}
        onDiscard={() => {
          setSelectedUserId(null);
        }}
      />
      <DialogHeader>
        <DialogTitle>{t("chat.share.title")}</DialogTitle>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4">
        <QueryViewFeedback view={organizationView} />
        <div className="flex flex-col gap-2">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">{picker}</div>
            {candidates.type === "items" && selectedUserId !== null ? (
              <ShareRoleSelect
                disabled={busy}
                label={t("chat.share.newShareRole")}
                size={inviteControlSize}
                onChange={setNewShareRole}
                role={newShareRole}
              />
            ) : null}
            {candidates.type === "items" && selectedUserId !== null ? (
              <Button
                disabled={busy}
                disabledReason={t("chat.share.sharing")}
                size={inviteControlSize}
                onClick={addSelectedMember}
              >
                {t("chat.share.action")}
              </Button>
            ) : null}
          </div>
          {refusal === null ? null : (
            <p className="text-destructive text-sm" role="alert">
              {refusal}
            </p>
          )}
        </div>
        {sharesQuery.isError && (
          <Button
            variant="outline"
            onClick={() =>
              detached(sharesQuery.refetch(), "chat-thread-share-dialog.retry")
            }
          >
            {t("common.tryAgain")}
          </Button>
        )}
        <ShareAccessList
          onMatter={isMatterChat ? (role) => checkMatter(role) : undefined}
          directoryReady={
            organizationView.type === "items" &&
            organizationView.refetchError === undefined
          }
          organizationMembers={organizationMembers}
          onRemove={removeAccess}
          onRoleChange={changeRole}
          owner={{ image: user.image ?? null, name: user.name ?? user.email }}
          removing={busy}
          sharesView={sharesView}
        />
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          {t("common.done")}
        </DialogClose>
      </DialogFooter>
    </>
  );
};

type ShareAccessListProps = {
  onMatter: ((role: ChatThreadParticipantRole) => void) | undefined;
  sharesView: QueryView<ChatThreadShares, Error>;
  directoryReady: boolean;
  organizationMembers: Parameters<typeof shareAccessRows>[1];
  owner: { name: string; image: string | null };
  removing: boolean;
  onRemove: (row: ShareAccessRow) => void;
  onRoleChange: (row: ShareAccessRow, role: ChatThreadParticipantRole) => void;
};

const ROW_CLASS = cn("flex items-center gap-2", TOOLBAR_ROW_HEIGHT);
const AVATAR_CLASS = MATTER_INFO_ICON_SLOT_CLASS;

const ShareAccessList = ({
  sharesView,
  organizationMembers,
  directoryReady,
  owner,
  removing,
  onRemove,
  onRoleChange,
  onMatter,
}: ShareAccessListProps) => {
  const t = useTranslations();
  if (sharesView.type === "pending") {
    return <Skeleton className="h-8 w-full" />;
  }
  if (sharesView.type !== "items") {
    return <QueryViewFeedback view={sharesView} />;
  }
  const shares = sharesView.items;
  const rows = shareAccessRows(shares, organizationMembers);
  const matters = shares.requiredMatters;
  const single =
    totalMatters(matters) === 1 ? matters.visible.at(0) : undefined;
  const everyone =
    totalMatters(matters) > 1
      ? t("chat.share.everyoneInMatters")
      : t("chat.share.everyoneInMatter");
  const matterRow = rows.find((row) => row.type === "matter");
  const needsEmail = (row: Extract<ShareAccessRow, { type: "member" }>) =>
    !directoryReady ||
    !organizationMembers.some(
      (person) => person.userId === row.userId && person.user.name === row.name,
    ) ||
    organizationMembers.some(
      (person) => person.userId !== row.userId && person.user.name === row.name,
    ) ||
    rows.some(
      (other) =>
        other.type === "member" &&
        other.userId !== row.userId &&
        other.name === row.name,
    );
  return (
    <>
      <QueryViewFeedback view={sharesView} />
      <ul className="divide-y">
        {onMatter && (
          <li className={ROW_CLASS}>
            {single ? (
              <MatterIcon className={AVATAR_CLASS} matter={single} />
            ) : (
              <MatterIcon variant="none" className={AVATAR_CLASS} />
            )}
            <span className="min-w-0 flex-1 text-sm">{everyone}</span>
            <ShareRoleSelect
              disabled={removing}
              size={CONTROL_SIZE.sm}
              label={
                totalMatters(matters) > 1
                  ? t("chat.share.roleFor", { name: everyone })
                  : t("chat.share.roleForMatter")
              }
              role={matterRow?.role ?? null}
              onChange={onMatter}
              onRemove={matterRow ? () => onRemove(matterRow) : undefined}
            />
          </li>
        )}
        <li className={ROW_CLASS}>
          <UserIdentity
            avatarClassName={AVATAR_CLASS}
            className="min-w-0 flex-1"
            image={owner.image}
            name={owner.name}
            nameClassName="text-sm"
          />
          <span className="text-muted-foreground ms-auto text-xs">
            {t("organization.roles.owner")}
          </span>
        </li>
        {rows.map(
          (row) =>
            row.type === "member" && (
              <li className={ROW_CLASS} key={row.userId}>
                <UserIdentity
                  avatarClassName={AVATAR_CLASS}
                  className="min-w-0 flex-1"
                  image={row.image}
                  name={row.name}
                  nameClassName="text-sm"
                  secondaryClassName="text-xs"
                  secondaryText={needsEmail(row) ? row.email : null}
                />
                <ShareRoleSelect
                  disabled={removing}
                  size={CONTROL_SIZE.sm}
                  label={t("chat.share.roleFor", {
                    name: needsEmail(row) ? row.email : row.name,
                  })}
                  onChange={(role) => onRoleChange(row, role)}
                  role={row.role}
                  onRemove={() => onRemove(row)}
                />
              </li>
            ),
        )}
      </ul>
      {rows.length === 0 && (
        <p className="text-muted-foreground text-sm">
          {t("chat.share.onlyYou")}
        </p>
      )}
    </>
  );
};

type RequiredMatters = ChatThreadShares["requiredMatters"];

const totalMatters = (matters: RequiredMatters | undefined) =>
  matters === undefined ? 0 : matters.visible.length + matters.unavailableCount;

const sameAudience = (
  left: RequiredMatters | undefined,
  right: RequiredMatters | undefined,
) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.unavailableCount === right.unavailableCount &&
    left.visible.length === right.visible.length &&
    left.visible.every(
      ({ id, name }, index) =>
        id === right.visible.at(index)?.id &&
        name === right.visible.at(index)?.name,
    ));

type ConfirmationState =
  | { type: "loading" }
  | {
      type: "error";
      message: string;
      last: { matters: RequiredMatters | undefined } | undefined;
    }
  | { type: "ready"; matters: RequiredMatters | undefined; changed: boolean };

const useMatterConfirmation = ({
  open,
  threadRef,
  busy,
  refetch,
  share,
  setPendingFirstShare,
  setRefusal,
}: {
  open: boolean;
  threadRef: ChatThreadRef;
  busy: boolean;
  refetch: () => Promise<QueryObserverResult<ChatThreadShares>>;
  share: (change: PendingFirstShare) => void;
  setPendingFirstShare: (change: PendingFirstShare) => void;
  setRefusal: (value: null) => void;
}) => {
  const t = useTranslations();
  const [confirmation, setConfirmation] = useState<ConfirmationState>({
    type: "loading",
  });
  const visit = useAsyncOwner(open ? threadRef.threadId : null);
  const check = useSingleFlight(visit);
  const checkMatter = (
    role: ChatThreadParticipantRole,
    previous?: ConfirmationState,
  ) => {
    if (threadRef.scope !== "workspace" || busy || check.isPending()) {
      return;
    }
    setRefusal(null);
    setPendingFirstShare({ type: "matter", role });
    if (previous?.type !== "ready") {
      setConfirmation({ type: "loading" });
    }
    detached(
      check.run(async () => {
        const result = await refetch();
        if (!visit.isCurrent()) {
          return;
        }
        if (!result.isSuccess) {
          let last;
          if (previous?.type === "ready") {
            last = previous;
          }
          if (previous?.type === "error") {
            last = previous.last;
          }
          setConfirmation({
            type: "error",
            last,
            message: userErrorFromThrown(
              result.error,
              t("chat.share.mattersFailed"),
            ),
          });
          return;
        }
        // A server from before the required-matters rollout omits the field.
        const matters = result.data.requiredMatters;
        if (
          previous?.type === "ready" &&
          sameAudience(previous.matters, matters)
        ) {
          share({ type: "matter", role });
          return;
        }
        setConfirmation({
          type: "ready",
          matters,
          changed:
            previous?.type === "ready" ||
            (previous?.type === "error" &&
              previous.last !== undefined &&
              !sameAudience(previous.last.matters, matters)),
        });
      }),
      "chat-thread-share-dialog.check-matters",
    );
  };

  return { checkMatter, confirmation, checking: check.pending };
};

const MatterConfirmation = ({
  state,
  busy,
  role,
  onConfirm,
  onBack,
}: {
  state: ConfirmationState;
  busy: boolean;
  role: ChatThreadParticipantRole;
  onConfirm: () => void;
  onBack: () => void;
}) => {
  const t = useTranslations();
  const matters = state.type === "ready" ? state.matters : undefined;
  const total = totalMatters(matters);
  const cowork = role === CHAT_THREAD_PARTICIPANT_ROLE.cowork;
  let description = cowork
    ? t("chat.share.confirmMattersCowork")
    : t("chat.share.confirmMatters");
  if (total === 0) {
    description = cowork
      ? t("chat.share.confirmAllMattersCowork")
      : t("chat.share.confirmAllMatters");
  } else if (total === 1 && matters?.unavailableCount === 0) {
    description = cowork
      ? t("chat.share.confirmMatterCowork")
      : t("chat.share.confirmMatter");
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("chat.share.confirmTitle")}</DialogTitle>
        {state.type === "ready" && (
          <DialogDescription>{description}</DialogDescription>
        )}
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-2">
        {state.type === "loading" && <Skeleton className="h-8 w-full" />}
        {state.type === "error" && <p role="alert">{state.message}</p>}
        {state.type === "ready" && (
          <>
            {state.changed && (
              <p role="alert">{t("chat.share.mattersChanged")}</p>
            )}
            {matters?.visible.map((matter) => (
              <div
                key={matter.id}
                className="flex items-center gap-2 text-start text-sm"
              >
                <MatterIcon className={AVATAR_CLASS} matter={matter} />
                <bdi>{matter.name}</bdi>
              </div>
            ))}
            {matters !== undefined && matters.unavailableCount > 0 && (
              <p className="text-muted-foreground text-sm">
                {t("chat.share.unavailableMatters", {
                  count: matters.unavailableCount,
                })}
              </p>
            )}
          </>
        )}
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={busy}
              disabledReason={t("chat.share.sharing")}
              onClick={onBack}
              variant="outline"
            >
              {t("common.back")}
            </Button>
          }
          main={
            <Button
              loading={busy || state.type === "loading"}
              onClick={onConfirm}
            >
              {state.type === "error"
                ? t("common.tryAgain")
                : t("chat.share.action")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};

const ROLE_LABEL_KEYS = {
  [CHAT_THREAD_PARTICIPANT_ROLE.view]: {
    label: "chat.share.roleView",
    description: "chat.share.roleViewDescription",
  },
  [CHAT_THREAD_PARTICIPANT_ROLE.cowork]: {
    label: "chat.share.roleCowork",
    description: "chat.share.roleCoworkDescription",
  },
} as const satisfies Record<
  ChatThreadParticipantRole,
  { label: TranslationKey; description: TranslationKey }
>;

const isShareRole = (value: unknown): value is ChatThreadParticipantRole =>
  CHAT_THREAD_PARTICIPANT_ROLES.some((role) => role === value);

/**
 * What one share lets its colleague do, as the members page picks a role:
 * each choice with a line saying what it allows.
 */
const ShareRoleSelect = ({
  size,
  role,
  label,
  disabled,
  onChange,
  onRemove,
}: {
  onRemove?: (() => void) | undefined;
  size: ControlSize;
  role: ChatThreadParticipantRole | null;
  label: string;
  disabled: boolean;
  onChange: (role: ChatThreadParticipantRole) => void;
}) => {
  const t = useTranslations();
  return (
    <Select
      disabled={disabled}
      onValueChange={(value) => {
        if (value === "remove") {
          onRemove?.();
          return;
        }
        if (isShareRole(value) && value !== role) {
          onChange(value);
        }
      }}
      value={role ?? "none"}
    >
      <SelectTrigger aria-label={label} className="w-auto shrink-0" size={size}>
        <SelectValue>
          {role === null ? t("tasks.noAccess") : t(ROLE_LABEL_KEYS[role].label)}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false} className="min-w-64">
        {CHAT_THREAD_PARTICIPANT_ROLES.map((value) => (
          <SelectItem
            key={value}
            label={t(ROLE_LABEL_KEYS[value].label)}
            value={value}
          >
            <div className="flex flex-col gap-0.5 py-0.5">
              <span>{t(ROLE_LABEL_KEYS[value].label)}</span>
              <span className="text-muted-foreground text-xs leading-tight">
                {t(ROLE_LABEL_KEYS[value].description)}
              </span>
            </div>
          </SelectItem>
        ))}
        {onRemove && (
          <SelectItem value="remove" label={t("common.removeAccess")}>
            <span className="text-destructive">{t("common.removeAccess")}</span>
          </SelectItem>
        )}
      </SelectPopup>
    </Select>
  );
};
