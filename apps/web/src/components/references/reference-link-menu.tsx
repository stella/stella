import { createContext, type ReactNode, use, useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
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
import { openIsolatedWindow } from "@/lib/open-isolated-window";

type LinkAnchor = Pick<ContextMenuSurfaceOpenEvent, "anchor" | "returnFocus">;

// Keep the trigger mounted for focus return. Only the last requested matter
// needs the action hooks, including while its dialog or rename is open.
const CurrentMatterMenu = createContext<((close: () => void) => void) | null>(
  null,
);

export const MatterMenuScope = ({ children }: { children: ReactNode }) => {
  const closePrevious = useRef<(() => void) | null>(null);
  const activate = (close: () => void) => {
    closePrevious.current?.();
    closePrevious.current = close;
  };
  return <CurrentMatterMenu value={activate}>{children}</CurrentMatterMenu>;
};

export const MatterReferenceMenu = ({
  target,
  children,
}: {
  target: MatterTarget;
  children: ReactNode;
}) => {
  const activate = use(CurrentMatterMenu);
  const [request, setRequest] = useState<
    (LinkAnchor & { sequence: number }) | null
  >(null);
  const sequence = useRef(0);
  return (
    <span className="group/matter-reference">
      <ContextMenuSurface
        preserveNativeTargets={false}
        render={<span className="group-has-[input]/matter-reference:hidden" />}
        onOpenContextMenu={({ anchor, returnFocus }) => {
          activate?.(() => setRequest(null));
          sequence.current += 1;
          setRequest({ anchor, returnFocus, sequence: sequence.current });
        }}
      >
        {children}
      </ContextMenuSurface>
      {request && (
        <ActiveMatterMenu
          key={request.sequence}
          initial={request}
          target={target}
        />
      )}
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
  const [at, setAt] = useState<LinkAnchor | null>(null);
  return (
    <ContextMenuSurface
      preserveNativeTargets={false}
      render={<span />}
      onOpenContextMenu={({ anchor, returnFocus }) =>
        setAt({ anchor, returnFocus })
      }
    >
      {children}
      {at && <ReferenceMenu href={href} at={at} close={() => setAt(null)} />}
    </ContextMenuSurface>
  );
};
