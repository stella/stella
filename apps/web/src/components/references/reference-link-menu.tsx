import { createContext, type ReactNode, use, useRef, useState } from "react";

import type { Result } from "better-result";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { useLatestCallback } from "@stll/ui/effects";
import {
  ContextMenuSurface,
  type ContextMenuSurfaceOpenEvent,
} from "@stll/ui/entity-actions";
import { ClipboardCopyIcon, ExternalLinkIcon } from "@stll/ui/icons";
import { Menu, MenuAnchor, MenuItem, MenuPopup } from "@stll/ui/menu";

import { useCopyControl } from "@/components/copy-control";
import { InlineEdit } from "@/components/inline-edit";
import {
  type MatterTarget,
  useMatterContextMenu,
} from "@/components/workspaces/matter-context-menu";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { openIsolatedWindow } from "@/lib/open-isolated-window";

type LinkAnchor = Pick<ContextMenuSurfaceOpenEvent, "anchor" | "returnFocus">;

// Keep the trigger mounted for focus return. Only the last requested matter
// needs the action hooks, including while its dialog or rename is open.
const CurrentMatterMenu = createContext<
  ((close: (() => void) | null) => void) | null
>(null);

export const MatterMenuScope = ({ children }: { children: ReactNode }) => {
  const closePrevious = useRef<(() => void) | null>(null);
  const activate = useLatestCallback((close: (() => void) | null) => {
    closePrevious.current?.();
    closePrevious.current = close;
  });
  return <CurrentMatterMenu value={activate}>{children}</CurrentMatterMenu>;
};

type MatterRequest = LinkAnchor & {
  sequence: number;
  target: MatterTarget | null;
};

export const MatterReferenceMenu = ({
  target,
  lookup,
  open,
  checking,
  preload,
  unavailable,
  children,
}: {
  target: MatterTarget | null;
  lookup: () => Promise<Result<MatterTarget | null, unknown>>;
  open: () => void;
  checking: boolean;
  preload: () => boolean;
  unavailable: ReactNode;
  children: (activate: (element: HTMLElement) => void) => ReactNode;
}) => {
  const t = useTranslations();
  const activate = use(CurrentMatterMenu);
  const [request, setRequest] = useState<MatterRequest | null>(null);
  const sequence = useRef(0);
  const [focused, setFocused] = useState(false);
  if (unavailable !== null && !focused) {
    return <span>{unavailable}</span>;
  }
  const prepare = () => {
    if (preload()) {
      detached(lookup(), "reference-chip.check-archive");
    }
  };
  const lookupForAction = async (isCurrent: () => boolean) => {
    const result = await lookup();
    if (!isCurrent()) {
      return null;
    }
    if (result.isErr()) {
      notifyUserError(result.error, t("chat.composerMenu.mattersLoadFailed"));
      return null;
    }
    return result.value;
  };
  const visit = async (element: HTMLElement) => {
    // A later reference can take over while the shared read is in flight.
    const visitState = { current: true };
    activate?.(() => {
      visitState.current = false;
    });
    const isCurrent = () => visitState.current && element.isConnected;
    const found = target ?? (await lookupForAction(isCurrent));
    if (found && isCurrent()) {
      open();
    }
  };
  const closeMenu = () => {
    sequence.current += 1;
    setRequest(null);
  };
  const showMenu = async ({ anchor, returnFocus }: LinkAnchor) => {
    activate?.(closeMenu);
    sequence.current += 1;
    const id = sequence.current;
    const at = { anchor, returnFocus, sequence: id };
    setRequest({ ...at, target });
    if (target) {
      return;
    }
    const found = await lookupForAction(
      () => sequence.current === id && returnFocus?.isConnected !== false,
    );
    setRequest((current) => {
      if (current?.sequence !== id) {
        return current;
      }
      return found ? { ...at, target: found } : null;
    });
  };
  return (
    <span
      className="group/matter-reference"
      aria-busy={checking}
      onFocus={() => {
        if (!target) {
          setFocused(true);
          prepare();
        }
      }}
      onBlur={() => setFocused(false)}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") {
          prepare();
        }
      }}
    >
      <ContextMenuSurface
        preserveNativeTargets={false}
        render={<span className="group-has-[input]/matter-reference:hidden" />}
        onOpenContextMenu={(at) =>
          detached(showMenu(at), "reference-chip.menu")
        }
      >
        {children((element) =>
          detached(visit(element), "reference-chip.visit"),
        )}
      </ContextMenuSurface>
      {request &&
        (request.target ? (
          <ActiveMatterMenu
            key={request.sequence}
            initial={request}
            target={request.target}
          />
        ) : (
          <ReferenceMenu
            key={request.sequence}
            at={request}
            href={null}
            close={closeMenu}
          />
        ))}
    </span>
  );
};

const ActiveMatterMenu = ({
  target,
  initial,
}: {
  target: MatterTarget;
  initial: LinkAnchor;
}) => {
  const t = useTranslations();
  const { menu, dialogs, rename } = useMatterContextMenu(target, initial);
  return (
    <>
      {rename.status === "editing" && (
        <InlineEdit
          inputAriaLabel={t("workspaces.create.matterName")}
          maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
          onCancel={rename.cancel}
          onChange={rename.setDraft}
          onCommit={rename.commit}
          value={rename.draft}
        />
      )}
      {menu}
      {dialogs}
    </>
  );
};

const ReferenceMenu = ({
  href,
  at,
  close,
}: {
  href: string | null;
  at: LinkAnchor;
  close: () => void;
}) => {
  const t = useTranslations();
  const control = useCopyControl({ confirmation: "toast" });
  return (
    <Menu
      open
      onOpenChange={(open) => {
        if (!open) {
          close();
        }
      }}
    >
      <MenuAnchor />
      <MenuPopup anchor={at.anchor} finalFocus={() => at.returnFocus}>
        <MenuItem
          disabled={href === null}
          onClick={() => {
            if (href !== null) {
              openIsolatedWindow(href);
            }
          }}
        >
          <ExternalLinkIcon />
          {t("common.openInNewTab")}
        </MenuItem>
        <MenuItem
          disabled={href === null}
          onClick={() => {
            if (href !== null) {
              detached(
                control.copy(new URL(href, window.location.origin).href),
                "reference-chip.copy",
              );
            }
          }}
        >
          <ClipboardCopyIcon />
          {t("common.copyLink")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
};

export const ReferenceLinkMenu = ({
  href,
  children,
}: {
  href: string | null;
  children: ReactNode;
}) => {
  const activate = use(CurrentMatterMenu);
  const [at, setAt] = useState<LinkAnchor | null>(null);
  return (
    <ContextMenuSurface
      preserveNativeTargets={false}
      render={<span onClickCapture={() => activate?.(null)} />}
      onOpenContextMenu={({ anchor, returnFocus }) => {
        activate?.(null);
        setAt({ anchor, returnFocus });
      }}
    >
      {children}
      {at && <ReferenceMenu href={href} at={at} close={() => setAt(null)} />}
    </ContextMenuSurface>
  );
};
