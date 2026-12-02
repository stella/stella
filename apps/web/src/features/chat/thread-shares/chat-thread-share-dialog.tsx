import { useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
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
import { TrashIcon, UsersIcon } from "@stll/ui/icons";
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
  type ChatThreadShareChange,
  type ChatThreadShares,
  chatThreadSharesOptions,
  useChangeChatThreadShares,
} from "@/features/chat/thread-shares/thread-shares-queries";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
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
      <ChatThreadShareDialogBody threadRef={threadRef} />
    </DialogPopup>
  </Dialog>
);

/** A first share waiting for the owner to confirm it. */
type PendingFirstShare =
  { type: "member"; userId: string; name: string } | { type: "matter" };

const ChatThreadShareDialogBody = ({
  threadRef,
}: {
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const user = useAuthenticatedUser();
  const organizationView = queryView(
    useQuery(organizationOptions(user.activeOrganizationId)),
  );
  const sharesView = queryView(
    useQuery(
      chatThreadSharesOptions({
        activeOrganizationId: user.activeOrganizationId,
        threadRef,
      }),
    ),
  );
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
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [pendingFirstShare, setPendingFirstShare] =
    useState<PendingFirstShare | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  const shares = sharesView.type === "items" ? sharesView.items : null;
  const organizationMembers =
    organizationView.type === "items" ? organizationView.items.members : [];
  const isMatterChat = threadRef.scope === "workspace";

  const share = (change: PendingFirstShare) => {
    const request: ChatThreadShareChange =
      change.type === "member"
        ? { type: "addMember", userId: change.userId }
        : { type: "shareWithMatter" };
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

  // The first share of a thread only its owner has seen asks once; so does a
  // share made before the list has said whether it is the first.
  const requestShare = (change: PendingFirstShare) => {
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
    requestShare({ type: "member", userId: member.userId, name: member.name });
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

  if (pendingFirstShare !== null) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t("chat.share.confirmTitle")}</DialogTitle>
          <DialogDescription>
            {pendingFirstShare.type === "member"
              ? t("chat.share.confirmMember", { name: pendingFirstShare.name })
              : t("chat.share.confirmMatter")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            disabled={changeShares.isPending}
            disabledReason={t("chat.share.sharing")}
            onClick={() => setPendingFirstShare(null)}
            variant="outline"
          >
            {t("common.back")}
          </Button>
          <Button
            loading={changeShares.isPending}
            onClick={() => share(pendingFirstShare)}
          >
            {t("chat.share.action")}
          </Button>
        </DialogFooter>
      </>
    );
  }

  const picker = (() => {
    switch (candidates.type) {
      case "pending":
      case "error":
        return null;
      case "empty":
        return (
          <p className="text-muted-foreground text-sm">
            {t("workspaces.leadPicker.noMatchingMembers")}
          </p>
        );
      case "items":
        return (
          <MemberCombobox
            autoFocus
            choice={{ type: MEMBER_CHOICE.member }}
            label={t("chat.share.addPerson")}
            members={candidates.members}
            onSubmit={addSelectedMember}
            onValueChange={(userId) => {
              setRefusal(null);
              setSelectedUserId(userId);
            }}
            placeholder={t("common.searchMembers")}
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
        <DialogDescription>{t("chat.share.description")}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4">
        <QueryViewFeedback view={organizationView} />
        <div className="flex flex-col gap-2">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">{picker}</div>
            {candidates.type === "items" ? (
              <Button
                disabled={selectedUserId === null || changeShares.isPending}
                disabledReason={
                  changeShares.isPending
                    ? t("chat.share.sharing")
                    : t("chat.share.selectPerson")
                }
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
        {isMatterChat && shares !== null && shares.matterShare === null ? (
          <Button
            className="self-start"
            disabled={changeShares.isPending}
            disabledReason={t("chat.share.sharing")}
            onClick={() => requestShare({ type: "matter" })}
            variant="outline"
          >
            <UsersIcon />
            {t("chat.share.shareWithMatter")}
          </Button>
        ) : null}
        <section className="flex flex-col">
          <h3 className="text-muted-foreground text-sm font-medium">
            {t("chat.share.whoHasAccess")}
          </h3>
          <ShareAccessList
            organizationMembers={organizationMembers}
            onRemove={removeAccess}
            owner={{ image: user.image ?? null, name: user.name ?? user.email }}
            removing={changeShares.isPending}
            sharesView={sharesView}
          />
        </section>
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
  sharesView: QueryView<ChatThreadShares, Error>;
  organizationMembers: Parameters<typeof shareAccessRows>[1];
  owner: { name: string; image: string | null };
  removing: boolean;
  onRemove: (row: ShareAccessRow) => void;
};

const ROW_CLASS = cn("flex items-center gap-2", TOOLBAR_ROW_HEIGHT);
const AVATAR_CLASS = MATTER_INFO_ICON_SLOT_CLASS;

const ShareAccessList = ({
  sharesView,
  organizationMembers,
  owner,
  removing,
  onRemove,
}: ShareAccessListProps) => {
  const t = useTranslations();
  const ownerRow = (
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
  );
  switch (sharesView.type) {
    case "pending":
      return (
        <ul aria-busy="true">
          {ownerRow}
          <li className={ROW_CLASS}>
            <span className="sr-only" role="status">
              {t("common.loading")}
            </span>
            <Skeleton className="size-7 shrink-0 rounded-full" />
            <Skeleton className="h-3.5 w-40" />
          </li>
        </ul>
      );
    case "error":
      return <QueryViewFeedback view={sharesView} />;
    case "empty":
    case "items": {
      const rows =
        sharesView.type === "items"
          ? shareAccessRows(sharesView.items, organizationMembers)
          : [];
      return (
        <>
          <QueryViewFeedback view={sharesView} />
          <ul>
            {ownerRow}
            {rows.map((row) => (
              <li
                className={ROW_CLASS}
                key={row.type === "member" ? row.userId : "matter"}
              >
                {row.type === "member" ? (
                  <UserIdentity
                    avatarClassName={AVATAR_CLASS}
                    className="min-w-0 flex-1"
                    image={row.image}
                    name={row.name}
                    nameClassName="text-sm"
                    secondaryClassName="text-xs"
                    secondaryText={row.email}
                  />
                ) : (
                  <span className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                    <span
                      aria-hidden="true"
                      className={cn(
                        MATTER_INFO_ICON_SLOT_CLASS,
                        "bg-muted text-muted-foreground rounded-full",
                      )}
                    >
                      <UsersIcon className="size-3.5" />
                    </span>
                    {t("chat.share.everyoneInMatter")}
                  </span>
                )}
                <Button
                  aria-label={
                    row.type === "member"
                      ? t("chat.share.removeAccessFor", { name: row.name })
                      : t("chat.share.stopSharingWithMatter")
                  }
                  className="ms-auto"
                  disabled={removing}
                  disabledReason={t("common.removing")}
                  onClick={() => onRemove(row)}
                  size="icon-xs"
                  variant="ghost"
                >
                  <TrashIcon className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
          {rows.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {t("chat.share.onlyYou")}
            </p>
          ) : null}
        </>
      );
    }
    default:
      sharesView satisfies never;
      return panic("Unhandled thread shares state");
  }
};
