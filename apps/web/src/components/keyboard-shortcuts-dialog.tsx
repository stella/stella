import { useId, useState } from "react";

import { useHotkeyRecorder } from "@tanstack/react-hotkeys";
import type { HotkeyChord } from "@tanstack/react-hotkeys";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { isEditableEventTarget } from "@stll/ui/editable-target";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { PencilIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { useFormatHotkey } from "@/hooks/use-hydration-safe-hotkey-platform";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { formatShortcutBinding, SHOW_SHORTCUTS_KEY } from "@/lib/hotkeys";
import type {
  ShortcutBinding,
  ShortcutDescriptor,
  ShortcutGroup,
  ShortcutId,
} from "@/lib/hotkeys";
import { useKeyboardShortcutsDialogStore } from "@/lib/keyboard-shortcuts-dialog-store";
import type { RebindError } from "@/lib/shortcut-overrides";
import { useEffectiveShortcutGroups } from "@/lib/use-effective-shortcuts";
import { useShortcutEchoStore } from "@/lib/use-shortcut-echo";
import { useShortcutRebinding } from "@/lib/use-shortcut-rebinding";

/**
 * A browsable reference of every app-level keyboard shortcut, opened with `?`
 * or from the Settings entry. Renders the per-user effective registry, flashes
 * the row for whatever shortcut was just pressed, and lets the user rebind
 * hotkey-chord shortcuts in place.
 */
export const KeyboardShortcutsDialog = () => {
  const t = useTranslations();
  const { isOpen, open, setOpen } = useKeyboardShortcutsDialogStore();
  useShowShortcutsHotkey(open);

  const groups = useEffectiveShortcutGroups();

  return (
    <Dialog onOpenChange={setOpen} open={isOpen}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("navigation.shortcutsDialog.title")}</DialogTitle>
          <DialogDescription>
            {t("navigation.shortcutsDialog.description")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-6">
          {groups.map((group) => (
            <ShortcutGroupSection group={group} key={group.categoryKey} />
          ))}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};

type ShortcutGroupSectionProps = {
  group: ShortcutGroup;
};

const ShortcutGroupSection = ({ group }: ShortcutGroupSectionProps) => {
  const t = useTranslations();
  const headingId = useId();
  const { overrides, rebind, reset } = useShortcutRebinding();

  return (
    <section aria-labelledby={headingId}>
      {/* Rendered as authored: a category can name the brand, which is
          always lowercase, and CSS casing would also override each locale's
          own capitalization. */}
      <Heading
        className="mb-2"
        level={3}
        tone="muted"
        variant="note"
        id={headingId}
      >
        {t(group.categoryKey)}
      </Heading>
      <ul className="flex flex-col gap-1">
        {group.shortcuts.map((shortcut) => (
          <ShortcutRow
            isOverridden={overrides[shortcut.id] !== undefined}
            key={shortcut.id}
            onRebind={rebind}
            onReset={reset}
            shortcut={shortcut}
          />
        ))}
      </ul>
    </section>
  );
};

type ShortcutRowProps = {
  shortcut: ShortcutDescriptor;
  isOverridden: boolean;
  onRebind: (
    id: ShortcutId,
    hotkey: HotkeyChord,
  ) => Promise<RebindError | null>;
  onReset: (id: ShortcutId) => Promise<void>;
};

const ShortcutRow = ({
  shortcut,
  isOverridden,
  onRebind,
  onReset,
}: ShortcutRowProps) => {
  const t = useTranslations();
  const isFlashing = useShortcutEchoStore(
    (store) => store.echo?.shortcutId === shortcut.id,
  );

  return (
    <li
      className={cn(
        "group flex items-center justify-between gap-4 rounded-sm px-1 py-1",
        isFlashing && "bg-accent/60",
      )}
    >
      <span className="text-foreground text-sm">{t(shortcut.labelKey)}</span>
      {shortcut.binding.type === "hotkey" ? (
        <RebindableBinding
          hotkey={shortcut.binding.hotkey}
          id={shortcut.id}
          isOverridden={isOverridden}
          onRebind={onRebind}
          onReset={onReset}
        />
      ) : (
        <FixedBinding binding={shortcut.binding} />
      )}
    </li>
  );
};

/**
 * A binding this dialog shows but cannot change: a layout character (`?`),
 * or a chord stella desktop owns (changed in the desktop app).
 */
const FixedBinding = ({
  binding,
}: {
  binding: Exclude<ShortcutBinding, { type: "hotkey" }>;
}) => {
  const formatHotkey = useFormatHotkey();
  return (
    <kbd className="border-border bg-muted text-muted-foreground rounded-sm border px-1.5 py-0.5 text-xs">
      {formatShortcutBinding(binding, formatHotkey)}
    </kbd>
  );
};

type RebindableBindingProps = {
  id: ShortcutId;
  hotkey: HotkeyChord;
  isOverridden: boolean;
  onRebind: (
    id: ShortcutId,
    hotkey: HotkeyChord,
  ) => Promise<RebindError | null>;
  onReset: (id: ShortcutId) => Promise<void>;
};

const RebindableBinding = ({
  id,
  hotkey,
  isOverridden,
  onRebind,
  onReset,
}: RebindableBindingProps) => {
  const t = useTranslations();
  const formatHotkey = useFormatHotkey();
  const [pending, setPending] = useState<HotkeyChord | null>(null);
  const [rebindError, setRebindError] = useState<RebindError | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const recorder = useHotkeyRecorder({
    onRecord: (recorded) => {
      setPending(recorded);
    },
  });

  const isEditing = recorder.isRecording || pending !== null;
  const preview = pending ?? recorder.recordedHotkey;

  const startEdit = () => {
    setRebindError(null);
    setPending(null);
    recorder.startRecording();
  };

  const cancelEdit = () => {
    recorder.cancelRecording();
    setPending(null);
    setRebindError(null);
  };

  const save = async () => {
    if (!pending) {
      return;
    }
    setIsBusy(true);
    setRebindError(null);
    try {
      const rejection = await onRebind(id, pending);
      if (rejection) {
        setRebindError(rejection);
        return;
      }
      setPending(null);
    } catch (error) {
      getAnalytics().captureError(error, {
        fingerprintKey: "RebindableBinding.save:failure",
        scope: { type: "handler", handlerId: "RebindableBinding.save:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    } finally {
      setIsBusy(false);
    }
  };

  const resetToDefault = async () => {
    setIsBusy(true);
    try {
      await onReset(id);
    } catch (error) {
      getAnalytics().captureError(error, {
        fingerprintKey: "RebindableBinding.resetToDefault:failure",
        scope: {
          type: "handler",
          handlerId: "RebindableBinding.resetToDefault:failure",
        },
      });
      notifyUserError(error, t("errors.actionFailed"));
    } finally {
      setIsBusy(false);
    }
  };

  const errorText = (() => {
    if (!rebindError) {
      return null;
    }
    switch (rebindError.type) {
      case "collision":
        return t("navigation.shortcutsDialog.collision", {
          label: t(rebindError.conflictLabelKey),
        });
      case "invalidBinding":
        return t("navigation.shortcutsDialog.invalidBinding");
      case "notRebindable":
        return t("navigation.shortcutsDialog.notRebindable");
      default: {
        rebindError satisfies never;
        return panic(`Unhandled rebind error: ${String(rebindError)}`);
      }
    }
  })();

  if (isEditing) {
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="flex items-center gap-2">
          <kbd className="border-primary bg-muted text-foreground min-w-16 rounded-sm border border-dashed px-1.5 py-0.5 text-center text-xs">
            {preview
              ? formatHotkey(preview)
              : t("navigation.shortcutsDialog.pressKeys")}
          </kbd>
          <Button
            disabled={!pending || isBusy}
            disabledReason={
              isBusy
                ? t("common.saving")
                : t("navigation.shortcutsDialog.pressKeys")
            }
            onClick={() => {
              detached(save(), "keyboard-shortcuts-dialog.save");
            }}
            size="sm"
            variant="default"
          >
            {t("common.save")}
          </Button>
          <Button onClick={cancelEdit} size="sm" variant="ghost">
            {t("common.cancel")}
          </Button>
        </div>
        {errorText ? (
          <span className="text-destructive text-xs">{errorText}</span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      {isOverridden ? (
        <Button
          disabled={isBusy}
          disabledReason={t("common.saving")}
          onClick={() => {
            detached(resetToDefault(), "keyboard-shortcuts-dialog.reset");
          }}
          size="sm"
          variant="ghost"
        >
          {t("common.resetToDefault")}
        </Button>
      ) : null}
      <kbd className="border-border bg-muted text-muted-foreground rounded-sm border px-1.5 py-0.5 text-xs">
        {formatShortcutBinding({ type: "hotkey", hotkey }, formatHotkey)}
      </kbd>
      <Button
        // Coarse pointers show the edit action at rest; mouse users reveal it
        // on hover, keyboard users on focus-visible. Not focus-within: the
        // dialog focuses the first row's button on open, which would pin it
        // visible there for mouse users.
        aria-label={t("navigation.shortcutsDialog.editShortcut")}
        className={cn(
          "text-muted-foreground opacity-0 transition-opacity",
          "group-hover:opacity-100 pointer-coarse:opacity-100",
          "focus-visible:opacity-100",
        )}
        disabled={isBusy}
        disabledReason={t("common.saving")}
        onClick={startEdit}
        size="icon-sm"
        variant="ghost"
      >
        <PencilIcon className="size-3.5" />
      </Button>
    </div>
  );
};

/**
 * Open the cheatsheet on `?`, but never while typing. `?` cannot be a
 * TanStack `HotkeyChord` (see `SHOW_SHORTCUTS_KEY`), so match the produced
 * character directly, which stays correct across keyboard layouts.
 */
const useShowShortcutsHotkey = (open: () => void) => {
  useExternalSyncEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) {
        return;
      }
      if (event.key !== SHOW_SHORTCUTS_KEY) {
        return;
      }
      // `?` is Shift + a layout-dependent key; a further Ctrl/Meta/Alt means
      // the user is reaching for a different chord, not the cheatsheet.
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (isEditableEventTarget(event.target)) {
        return;
      }
      event.preventDefault();
      open();
    };

    document.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      document.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [open]);
};
