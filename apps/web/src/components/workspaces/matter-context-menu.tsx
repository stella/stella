import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
/**
 * Shared matter context menu used by both the matter card grid
 * and the sidebar pinned items. Right-click to open.
 *
 * `MatterMenuItems` — the actual menu items, used by both
 * `MatterContextMenu` (card right-click) and the sidebar's
 * own Menu component to guarantee 1:1 parity.
 */
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  ContextMenuSurface,
  type ContextMenuSurfaceOpenEvent,
} from "@stll/ui/entity-actions";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ClipboardCopyIcon,
  ExternalLinkIcon,
  PenLineIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  Trash2Icon,
  UserPlusIcon,
} from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  Menu,
  MenuAnchor,
  MenuItem,
  MenuPopup,
  MenuSeparator,
} from "@stll/ui/menu";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useCopyControl } from "@/components/copy-control";
import { AddMemberDialog } from "@/components/workspaces/add-member-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { usePinnedStore } from "@/lib/pinned-store";
import { deleteMatterQueries } from "@/lib/workspaces/delete-matter-queries";
import {
  useArchiveWorkspace,
  useDeleteWorkspace,
  useUnarchiveWorkspace,
  useUpdateWorkspace,
} from "@/lib/workspaces/mutations";

import {
  canOfferAddMatterMember,
  matterMenuLifecycle,
} from "./matter-context-menu.logic";

// ── Shared menu items ────────────────────────────────────────

type MatterMenuBaseCallbacks = {
  onCreateMatter?: (() => void) | undefined;
  onOpenInNewTab: () => void;
  onRename: () => void;
  onAddMember: () => void;
  onCopyLink: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
  onArchive: () => void;
  isPinned: boolean;
  canUpdate: boolean;
  canDelete: boolean;
};

export type MatterMenuCallbacks =
  | (MatterMenuBaseCallbacks & {
      isArchived: true;
      onUnarchive: () => void;
    })
  | (MatterMenuBaseCallbacks & {
      isArchived: false;
      onUnarchive?: never;
    });

/**
 * Renders the canonical set of matter menu items.
 * Used inside both the card context menu and the sidebar menu
 * to guarantee identical actions, icons, and order.
 */
export const MatterMenuItems = (props: MatterMenuCallbacks) => {
  const t = useTranslations();
  const lifecycle = matterMenuLifecycle(props.isArchived, props.canUpdate);

  return (
    <>
      {props.onCreateMatter && (
        <>
          <MenuItem onClick={props.onCreateMatter}>
            <PlusIcon />
            {t("workspaces.createNewWorkspace")}
          </MenuItem>
          <MenuSeparator />
        </>
      )}
      <MenuItem onClick={props.onOpenInNewTab}>
        <ExternalLinkIcon />
        {t("common.openInNewTab")}
      </MenuItem>
      {props.canUpdate && (
        <MenuItem
          disabled={lifecycle.editing === "read-only"}
          onClick={props.onRename}
        >
          <PenLineIcon />
          {t("common.rename")}
        </MenuItem>
      )}
      {canOfferAddMatterMember(props.isArchived, props.canUpdate) && (
        <MenuItem onClick={props.onAddMember}>
          <UserPlusIcon />
          {t("chat.share.addPeople")}
        </MenuItem>
      )}
      <MenuItem onClick={props.onCopyLink}>
        <ClipboardCopyIcon />
        {t("common.copyLink")}
      </MenuItem>
      <MenuItem onClick={props.onTogglePin}>
        {props.isPinned ? <PinOffIcon /> : <PinIcon />}
        {props.isPinned ? t("common.unpin") : t("common.pin")}
      </MenuItem>
      {(props.canDelete || lifecycle.action !== "none") && <MenuSeparator />}
      {lifecycle.action === "unarchive" && (
        <MenuItem onClick={props.onUnarchive}>
          <ArchiveRestoreIcon />
          {t("workspaces.unarchiveMatter")}
        </MenuItem>
      )}
      {lifecycle.action === "archive" && (
        <MenuItem onClick={props.onArchive}>
          <ArchiveIcon />
          {t("common.archive")}
        </MenuItem>
      )}
      {props.canDelete && lifecycle.deletion === "unarchive-first" && (
        <div className="text-muted-foreground max-w-64 px-2 py-1 text-xs">
          {t("workspaces.unarchiveBeforeDelete")}
        </div>
      )}
      {props.canDelete && (
        <MenuItem
          disabled={lifecycle.deletion === "unarchive-first"}
          onClick={props.onDelete}
          variant="destructive"
        >
          <Trash2Icon />
          {t("common.delete")}
        </MenuItem>
      )}
    </>
  );
};

// ── Shared menu header ───────────────────────────────────────

type MatterMenuHeaderProps = {
  id: string;
  name: string;
  /** Client display name, or null for a personal matter. */
  clientName: string | null | undefined;
  color: string | null;
};

/**
 * The matter tile, name and client header shown above the menu items.
 * Rendered in every surface's popup so the menu looks identical
 * everywhere.
 */
export const MatterMenuHeader = ({
  id,
  name,
  clientName,
  color,
}: MatterMenuHeaderProps) => {
  const t = useTranslations();

  return (
    <div className="flex max-w-48 items-center gap-2 px-2 py-1.5">
      <MatterIcon matter={{ id, name, color }} className="size-5 shrink-0" />
      <div className="min-w-0">
        <TruncatedText
          className="text-xs font-medium"
          render={<BidiText as="div" />}
        >
          {name}
        </TruncatedText>
        {clientName !== undefined && (
          <TruncatedText
            className="text-muted-foreground text-xs"
            render={<BidiText as="div" />}
          >
            {clientName ?? t("workspaces.parties.personalLabel")}
          </TruncatedText>
        )}
      </div>
    </div>
  );
};

// ── Shared matter target + actions ───────────────────────────

/** The minimal matter shape every menu surface can produce. */
export type MatterTarget = {
  id: string;
  name: string;
  color: string | null;
  client: { displayName: string } | null;
  isArchived: boolean;
};

type UseMatterActionsOptions = {
  /** Surface-owned rename trigger (card uses inline edit, sidebar
   *  uses its whole-row inline rename). */
  onRename: () => void;
  /** Called after a successful delete (e.g. navigate away from the
   *  matter that was just deleted). */
  onDeleted?: () => void;
};

type MatterActions = {
  callbacks: MatterMenuCallbacks;
  dialogs: React.ReactNode;
};

/**
 * Owns all matter-menu behaviour (copy link, delete + confirm,
 * unarchive, pin, open-in-new-tab, add member + dialog) so every
 * surface shares one implementation. Rename stays surface-local and
 * is wired through `onRename`.
 */
export const useMatterActions = (
  target: MatterTarget,
  { onRename, onDeleted }: UseMatterActionsOptions,
): MatterActions => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const togglePin = usePinnedStore((s) => s.togglePin);
  const isPinned = usePinnedStore((s) => s.pinnedIds.has(target.id));
  const unarchiveWorkspace = useUnarchiveWorkspace();
  const archiveWorkspace = useArchiveWorkspace();
  const deleteWorkspace = useDeleteWorkspace({ errorOwner: "dialog" });
  const canUpdate = usePermissions({ workspace: ["update"] });
  const canDelete = usePermissions({ workspace: ["delete"] });

  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  // A menu item closes as it copies, so it confirms by toast. The link is
  // shown nowhere, so no selection the reader copies can be it.
  const linkCopy = useCopyControl({ confirmation: "toast" });
  const handleCopyLink = async () => {
    await linkCopy.copy(`${window.location.origin}/workspaces/${target.id}`);
  };

  const handleDelete = async (): Promise<DestructiveConfirmOutcome> => {
    if (deleteWorkspace.isPending) {
      return "keep-open";
    }

    const toastId = stellaToast.add({
      title: t("workspaces.deletingWorkspace"),
      type: "loading",
    });

    await deleteWorkspace.mutateAsync(
      { workspaceId: target.id },
      {
        onSuccess: () => {
          stellaToast.update(toastId, {
            title: t("success.workspaceDeletedSuccessfully"),
            type: "success",
          });
          detached(
            deleteMatterQueries({
              activeOrganizationId: user.activeOrganizationId,
              queryClient,
              userId: user.id,
              workspaceId: target.id,
            }),
            "matter-context-menu.delete-queries",
          );
          onDeleted?.();
        },
        onError: () => stellaToast.close(toastId),
      },
    );
    return "done";
  };

  const handleUnarchive = () => {
    unarchiveWorkspace.mutate({ workspaceId: target.id });
  };

  const base = {
    canUpdate,
    canDelete,
    isPinned,
    onAddMember: () => setAddMemberOpen(true),
    onCopyLink: () => {
      detached(handleCopyLink(), "matter-context-menu.copy-link");
    },
    onArchive: () =>
      archiveWorkspace.mutate(
        { workspaceId: target.id },
        {
          onError: (error) => {
            notifyUserError(error, t("errors.actionFailed"));
          },
        },
      ),
    onDelete: () => setDeleteOpen(true),
    onOpenInNewTab: () => {
      openIsolatedWindow(`/workspaces/${target.id}`);
    },
    onRename,
    onTogglePin: () => togglePin(target.id),
  } satisfies MatterMenuBaseCallbacks;

  const callbacks: MatterMenuCallbacks = target.isArchived
    ? { ...base, isArchived: true, onUnarchive: handleUnarchive }
    : { ...base, isArchived: false };

  const dialogs = (
    <>
      {addMemberOpen && (
        <AddMemberDialog
          onOpenChange={setAddMemberOpen}
          open={addMemberOpen}
          workspaceId={target.id}
        />
      )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={target.name}
        description={t("workspaces.deleteWorkspaceConfirmDescription")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.failedToDeleteWorkspace"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        loading={deleteWorkspace.isPending}
        onConfirm={handleDelete}
        onOpenChange={setDeleteOpen}
        open={deleteOpen}
        title={t("workspaces.deleteWorkspace")}
      />
    </>
  );

  return { callbacks, dialogs };
};

// ── Rename state ─────────────────────────────────────────────

type RenameState =
  | { status: "idle" }
  | {
      status: "editing";
      draft: string;
      setDraft: (v: string) => void;
      commit: () => void;
      cancel: () => void;
    };

// ── useMatterContextMenu (right-click menu primitive) ────────

type MatterContextMenuChildArgs = {
  rename: RenameState;
  /** True while the right-click menu is open, so the consumer can keep
   *  the source visually highlighted for the duration of the menu. */
  menuOpen: boolean;
};

type MatterContextMenuController = MatterContextMenuChildArgs & {
  /** Pass to `ContextMenuSurface` to open the menu on right-click. */
  onOpenContextMenu: (details: ContextMenuSurfaceOpenEvent) => void;
  /** The menu itself; render once near the trigger. */
  menu: React.ReactNode;
  /** Rename + delete + add-member dialogs; render once near the trigger. */
  dialogs: React.ReactNode;
};

/**
 * The shared right-click menu for a matter, as a hook. Used directly by
 * surfaces whose trigger element cannot be wrapped in a `<div>` (e.g. a
 * table `<TableRow>`); most surfaces use the `<MatterContextMenu>` wrapper
 * below instead. Both render the exact same header + items + dialogs.
 */
export const useMatterContextMenu = (
  target: MatterTarget,
  initial?: Pick<ContextMenuSurfaceOpenEvent, "anchor" | "returnFocus">,
): MatterContextMenuController => {
  const updateWorkspace = useUpdateWorkspace();

  const [menuOpen, setMenuOpen] = useState(initial !== undefined);
  const [menuOpener, setMenuOpener] = useState(initial?.returnFocus ?? null);
  const [menuAnchor, setMenuAnchor] = useState<{
    getBoundingClientRect: () => DOMRect;
  } | null>(initial?.anchor ?? null);

  const [rename, setRename] = useState<
    { status: "idle" } | { status: "editing"; draft: string }
  >({ status: "idle" });

  const commitRename = () => {
    if (rename.status !== "editing") {
      return;
    }

    const trimmed = rename.draft.trim();
    if (trimmed && trimmed !== target.name) {
      updateWorkspace.mutate({
        workspaceId: target.id,
        update: { type: "name", value: trimmed },
      });
    }
    setRename({ status: "idle" });
  };

  const renameState: RenameState =
    rename.status === "editing"
      ? {
          status: "editing",
          draft: rename.draft,
          setDraft: (draft) => setRename({ status: "editing", draft }),
          commit: commitRename,
          cancel: () => setRename({ status: "idle" }),
        }
      : { status: "idle" };

  const { callbacks, dialogs } = useMatterActions(target, {
    // Intentionally no onCreateMatter — right-clicking an existing matter
    // is a matter-scoped action, not a page-level one.
    onRename: () => setRename({ status: "editing", draft: target.name }),
  });

  const menu = (
    <Menu
      onOpenChange={(nextOpen) => {
        setMenuOpen(nextOpen);
        if (!nextOpen) {
          setMenuAnchor(null);
        }
      }}
      open={menuOpen}
    >
      <MenuAnchor />
      <MenuPopup
        anchor={menuAnchor ?? undefined}
        className="z-50"
        finalFocus={() => menuOpener}
      >
        <MatterMenuHeader
          clientName={
            initial ? undefined : (target.client?.displayName ?? null)
          }
          color={target.color}
          id={target.id}
          name={target.name}
        />
        <MenuSeparator />
        <MatterMenuItems {...callbacks} />
      </MenuPopup>
    </Menu>
  );

  return {
    menu,
    dialogs,
    menuOpen,
    rename: renameState,
    onOpenContextMenu: ({ anchor, returnFocus, event }) => {
      setMenuOpener(
        returnFocus ??
          (event.currentTarget instanceof HTMLElement
            ? event.currentTarget
            : null),
      );
      setMenuAnchor(anchor);
      setMenuOpen(true);
    },
  };
};

// ── MatterContextMenu (wrapper) ──────────────────────────────

type MatterContextMenuProps = {
  target: MatterTarget;
  className?: string;
  children:
    React.ReactNode | ((args: MatterContextMenuChildArgs) => React.ReactNode);
};

export const MatterContextMenu = ({
  target,
  className,
  children,
}: MatterContextMenuProps) => {
  const { onOpenContextMenu, menu, dialogs, rename, menuOpen } =
    useMatterContextMenu(target);

  return (
    <ContextMenuSurface
      onOpenContextMenu={onOpenContextMenu}
      preserveNativeTargets={false}
      render={<div className={className} />}
    >
      {typeof children === "function"
        ? children({ rename, menuOpen })
        : children}
      {menu}
      {dialogs}
    </ContextMenuSurface>
  );
};
