import type * as React from "react";
import { useRef } from "react";

import { useHotkey } from "@tanstack/react-hotkeys";
import { useTranslations } from "use-intl";

import { useHasMounted, useLayoutSyncEffect } from "@stll/ui/effects";
import {
  PanelTrigger,
  Sidebar as SidebarShell,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  sidebarIdentityTriggerClassName,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider as SidebarProviderShell,
  SidebarSeparator,
  SidebarTrigger as SidebarTriggerShell,
  useSidebar,
  useSidebarInlineSize,
  useSidebarLayout,
} from "@stll/ui/sidebar";

import { usePersistedSidebarOpen } from "@/hooks/use-persisted-sidebar-open";
import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { useEffectiveHotkey } from "@/lib/use-effective-shortcuts";
import { captureDialogReturnFocus } from "@/lib/workspaces/dialog-return-focus";

/**
 * App glue around `@stll/ui/sidebar`'s generic shell: wires the app's
 * persisted presentation preference in as a controlled value. The
 * shell itself stays host-agnostic and does not persist anything on its own.
 */
const SidebarProvider = ({
  open: openProp,
  onOpenChange: setOpenProp,
  ...props
}: React.ComponentProps<typeof SidebarProviderShell>) => {
  // Read `defaultOpen` off the forwarded rest object (rather than destructuring
  // it out) so it reaches `SidebarProviderShell` exactly as received: with
  // `exactOptionalPropertyTypes`, re-attaching it from a `boolean | undefined`
  // local would widen the prop to explicit `undefined`, which the shell's
  // `defaultOpen?: boolean` rejects.
  const { defaultOpen } = props;
  const {
    open: persistedOpen,
    persistOpen,
    setOpen: setPersistedOpen,
  } = usePersistedSidebarOpen({
    defaultOpen: defaultOpen ?? defaultPresentationPrefs.sidebarOpen,
    usePreference: defaultOpen === undefined && openProp === undefined,
  });

  const open = openProp ?? persistedOpen;
  const setOpen = (nextOpen: boolean) => {
    if (setOpenProp) {
      setOpenProp(nextOpen);
    } else {
      setPersistedOpen(nextOpen);
    }
    persistOpen(nextOpen);
  };

  return <SidebarProviderShell {...props} onOpenChange={setOpen} open={open} />;
};

/**
 * Registers the app's rebindable toggle-sidebar shortcut. The generic shell
 * exposes `toggleSidebar` via context but does not bind a hotkey itself,
 * since the binding (and its user-rebind support) is app-specific. Render
 * once as a child anywhere inside a `SidebarProvider` tree.
 */
const SidebarToggleHotkey = () => {
  const { toggleSidebar } = useSidebar();
  useHotkey(useEffectiveHotkey("toggleSidebar"), () => {
    toggleSidebar();
  });
  return null;
};

const Sidebar = ({
  dialogOpen = false,
  ...props
}: React.ComponentProps<typeof SidebarShell> & { dialogOpen?: boolean }) => {
  const t = useTranslations();
  const { setOpenMobile } = useSidebar();
  // A dialog lives beside the responsive sheet so closing the menu or
  // crossing the breakpoint cannot unmount its form.
  useLayoutSyncEffect(() => {
    if (dialogOpen) {
      setOpenMobile(false);
    }
  }, [dialogOpen, setOpenMobile]);

  return (
    <SidebarShell
      mobileDescription={t("navigation.sidebarDescription")}
      mobileTitle={t("navigation.sidebar")}
      {...props}
    />
  );
};

type DialogState = { state: "open" | "idle" | "closed" };

/** The drawer item and the phone's menu button can both be replaced during
 * rotation. Resolve them at close, but keep a shortcut's original focus. */
export const useSidebarDialogFocus = (
  subscribe?: (
    listener: (next: DialogState, prior: DialogState) => void,
  ) => () => void,
) => {
  const item = useRef<HTMLButtonElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const trigger = (button: HTMLButtonElement | null) => {
    item.current = button;
  };
  const rememberItem = () => {
    previous.current = item.current;
  };
  const rememberShortcut = (event: KeyboardEvent) => {
    previous.current =
      event.target instanceof HTMLElement ? event.target : null;
  };
  const popup = useRef<HTMLElement | null>(null);
  const popupRef = (node: HTMLDivElement | null) => {
    if (node) {
      popup.current = node;
    }
  };
  // Search autofocuses its input before the popup ref attaches. Remember
  // an outside opener when the store opens, before React mounts the form.
  useLayoutSyncEffect(
    () =>
      subscribe?.((next, prior) => {
        if (
          next.state !== "open" ||
          prior.state === "open" ||
          previous.current
        ) {
          return;
        }
        const active = captureDialogReturnFocus().current;
        if (active && active !== active.ownerDocument.body) {
          previous.current = active;
        }
      }),
    [subscribe],
  );
  const finalFocus = (): false => {
    const original = previous.current;
    previous.current = null;
    const closing = popup.current;
    popup.current = null;
    const owner = (closing ?? original)?.ownerDocument;
    if (!owner || !original) {
      return false;
    }
    const movedOutside = () => {
      const active = owner.activeElement;
      return (
        active?.isConnected &&
        active !== owner.body &&
        !closing?.contains(active)
      );
    };
    if (movedOutside()) {
      return false;
    }
    // Base UI resolves a callback during cleanup but focuses in a microtask.
    // A destination can claim focus between the two in the same commit.
    queueMicrotask(() => {
      if (movedOutside()) {
        return;
      }
      const target =
        original.isConnected && original !== owner.body
          ? original
          : (item.current ??
            owner.querySelector<HTMLElement>('[data-sidebar="trigger"]'));
      target?.focus({ preventScroll: true });
    });
    return false;
  };
  return { trigger, rememberItem, rememberShortcut, finalFocus, popupRef };
};

const SidebarTrigger = (
  props: React.ComponentProps<typeof SidebarTriggerShell>,
) => {
  const t = useTranslations();
  const mounted = useHasMounted();

  return (
    <SidebarTriggerShell
      label={t("navigation.toggleSidebar")}
      {...props}
      disabled={!mounted || props.disabled}
    />
  );
};

export {
  PanelTrigger,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  sidebarIdentityTriggerClassName,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarSeparator,
  SidebarToggleHotkey,
  SidebarTrigger,
  useSidebar,
  useSidebarInlineSize,
  useSidebarLayout,
};
