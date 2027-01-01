import { panic } from "better-result";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { SearchIcon } from "@stll/ui/icons";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@stll/ui/input-group";
import { typedCharacter } from "@stll/ui/typed-character";

import {
  isTabPick,
  isTriggerErase,
  POPUP_KEY_ROUTE,
  routePopupKey,
  scheduleSearchFocus,
} from "@/components/chat/composer-submenu-search.logic";
import { isMenuNavigationKey } from "@/components/menu-input-keys";

/** Long composer lists (Skills, Context, a matter's files, the matter picker)
 *  stay short enough to open level with their trigger instead of being
 *  shifted up to fit the viewport; the rest scrolls below the search field,
 *  which the popup pins as its header. */
export const COMPOSER_LIST_VIEWPORT_CLASS_NAME =
  "max-h-[min(22rem,var(--available-height))]";

/** The editor character that opened this search as a shortcut popup. The
 *  field leads with it instead of the magnifier, so the "/" or "@" the user
 *  typed stays visible, and Backspace past it closes the popup. */
export type ComposerSearchTrigger = {
  char: string;
  onErase: () => void;
};

type ComposerSubmenuSearchProps = {
  onChange: (value: string) => void;
  placeholder: string;
  ref: React.RefObject<HTMLInputElement | null>;
  value: string;
} & (
  | { appearance?: "field"; trigger?: ComposerSearchTrigger | undefined }
  | { appearance: "header"; trigger?: never }
);

export const ComposerSubmenuSearch = ({
  appearance = "field",
  onChange,
  placeholder,
  ref,
  trigger,
  value,
}: ComposerSubmenuSearchProps) => {
  // A key pressed while a hovered row (or the popup) holds focus: editing
  // keys go back to the field, so the query never stops taking input.
  const routeStrayKey = useLatestCallback((event: KeyboardEvent) => {
    const field = ref.current;
    if (!field || event.defaultPrevented || event.target === field) {
      return;
    }
    const route = routePopupKey({
      character: typedCharacter(event),
      hasTrigger: trigger !== undefined,
      key: event.key,
      value: field.value,
    });
    switch (route) {
      case POPUP_KEY_ROUTE.eraseTrigger:
        event.preventDefault();
        event.stopPropagation();
        trigger?.onErase();
        return;
      case POPUP_KEY_ROUTE.search:
        // Focusing during keydown hands the key's default action (the
        // character, the deletion) to the field. Stopping the event keeps
        // the menu's typeahead from moving focus back onto a row.
        event.stopPropagation();
        field.focus();
        return;
      case POPUP_KEY_ROUTE.menu:
        return;
      default:
        route satisfies never;
        panic(`Unhandled popup key route: ${String(route)}`);
    }
  });
  // Listens on the popup's own node: a nested submenu is a separate portal,
  // so its keys never reach this listener. Stable identity, so the listener
  // attaches once per popup rather than once per render.
  const bindPopupKeys = (node: HTMLDivElement | null) => {
    const popup = node?.closest('[role="menu"]');
    if (!(popup instanceof HTMLElement)) {
      return undefined;
    }
    const controller = new AbortController();
    popup.addEventListener("keydown", routeStrayKey, {
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  };

  const input = (
    <InputGroupInput
      type={appearance === "header" ? "search" : undefined}
      aria-label={placeholder}
      onChange={(event) => {
        onChange(event.target.value);
      }}
      onKeyDown={(event) => {
        if (trigger && isTriggerErase(event.key, value)) {
          event.preventDefault();
          event.stopPropagation();
          trigger.onErase();
          return;
        }
        if (!isMenuNavigationKey(event.key, "menu")) {
          event.stopPropagation();
        }
      }}
      placeholder={placeholder}
      ref={ref}
      size="sm"
      value={value}
    />
  );
  if (appearance === "header") {
    return (
      <div className="mx-1 mb-1 border-b py-1" ref={bindPopupKeys}>
        {input}
      </div>
    );
  }

  return (
    <div className="px-2 pt-1.5 pb-2" ref={bindPopupKeys}>
      <InputGroup>
        <InputGroupAddon>
          {trigger ? (
            <InputGroupText aria-hidden="true">{trigger.char}</InputGroupText>
          ) : (
            <SearchIcon />
          )}
        </InputGroupAddon>
        {input}
      </InputGroup>
    </div>
  );
};

/** Popup `onKeyDown` for the composer pickers: Tab picks the highlighted row
 *  the way Enter does, so a keyboard user can accept a match with either. */
export const pickHighlightedItemOnTab = (
  event: React.KeyboardEvent<HTMLElement>,
) => {
  const { target } = event;
  if (event.defaultPrevented || !(target instanceof HTMLElement)) {
    return;
  }
  if (
    !isTabPick({
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      key: event.key,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      targetRole: target.getAttribute("role"),
    })
  ) {
    return;
  }
  event.preventDefault();
  target.click();
};

export const useFocusSearchOnOpen = (
  open: boolean,
  ref: React.RefObject<HTMLInputElement | null>,
) => {
  useExternalSyncEffect(() => {
    if (!open) {
      return undefined;
    }

    return scheduleSearchFocus({ ref, scheduler: window });
  }, [open, ref]);
};
