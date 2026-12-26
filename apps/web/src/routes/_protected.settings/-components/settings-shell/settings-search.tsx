import { useId, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { SearchField } from "@stll/ui/search-field";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { useKeyboardShortcutsDialogStore } from "@/lib/keyboard-shortcuts-dialog-store";
import { findSettings } from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import type {
  SettingsAnswer,
  SettingsNavGroup,
} from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import { SETTINGS_NAV_ITEM_CLASS } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

type SettingsSearchProps = {
  groups: readonly SettingsNavGroup[];
  query: string;
  onQueryChange: (query: string) => void;
  /** An answer was opened: the search is over. */
  onOpened: (opens: SettingsAnswer["opens"]) => void;
  autoFocus?: boolean | undefined;
  /** Places the field and what it found. */
  children: (parts: {
    field: ReactNode;
    /** The answers, or `null` while nothing is typed. */
    answers: ReactNode;
  }) => ReactNode;
};

const ANSWER_CLASS = cn(
  SETTINGS_NAV_ITEM_CLASS,
  "flex-col items-stretch gap-0",
);

const SettingsAnswerPlace = ({ where }: Pick<SettingsAnswer, "where">) => {
  const t = useTranslations();
  if (where.type === "line") {
    // A sentence, read to its end.
    return (
      <span className="text-muted-foreground text-xs text-pretty whitespace-normal">
        {t(where.line)}
      </span>
    );
  }
  return (
    where.names.length > 0 && (
      <TruncatedText className="text-muted-foreground text-xs">
        {where.names.map((key) => t(key)).join(" · ")}
      </TruncatedText>
    )
  );
};

/**
 * "Search settings": the field and the pages it finds, from the list the menu
 * draws. Enter opens the best answer; the arrows walk the field and the
 * answers; Escape clears the search from either.
 */
export const SettingsSearch = ({
  autoFocus = false,
  children,
  groups,
  onOpened,
  onQueryChange,
  query,
}: SettingsSearchProps): ReactNode => {
  const t = useTranslations();
  const fieldRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const searching = query.trim() !== "";
  const answers = searching
    ? findSettings({ groups, query, translate: (key) => t(key) })
    : [];

  const openShortcuts = useKeyboardShortcutsDialogStore((state) => state.open);

  const links = () => {
    const list = listRef.current;
    return list === null
      ? []
      : [...list.querySelectorAll<HTMLElement>("a, button")];
  };

  const onFieldKeyDown = (event: KeyboardEvent) => {
    // A key that ends an input method's composition is not a command.
    if (event.nativeEvent.isComposing) {
      return;
    }
    const first = links().at(0);
    if (event.key === "ArrowDown" && first !== undefined) {
      event.preventDefault();
      first.focus();
    }
    if (event.key === "Enter" && first !== undefined) {
      event.preventDefault();
      first.click();
    }
  };

  const leaveSearch = (opens: SettingsAnswer["opens"]) => {
    // The answer goes away with the search; the field keeps the keyboard's
    // place where it stays on the page.
    fieldRef.current?.focus();
    onOpened(opens);
  };

  const onAnswerKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const all = links();
    const at = all.indexOf(event.currentTarget);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        all.at(at + 1)?.focus();
        return;
      case "ArrowUp":
        event.preventDefault();
        (at === 0 ? fieldRef.current : all.at(at - 1))?.focus();
        return;
      case "Escape":
        event.preventDefault();
        fieldRef.current?.focus();
        onQueryChange("");
        return;
      default:
        // Every other key keeps what it does on a link.
        return;
    }
  };

  return children({
    field: (
      <>
        <SearchField
          aria-controls={searching ? listId : undefined}
          aria-label={t("settings.menu.search")}
          autoFocus={autoFocus}
          clearLabel={t("common.clearSearch")}
          onKeyDown={onFieldKeyDown}
          onValueChange={onQueryChange}
          placeholder={t("settings.menu.search")}
          ref={fieldRef}
          value={query}
        />
        {/* Stands before anything is typed: a region that comes with its text
          is not read out. */}
        <span className="sr-only" role="status">
          {searching && t("search.resultCount", { count: answers.length })}
        </span>
      </>
    ),
    answers: searching ? (
      <>
        {answers.length === 0 && (
          <CollectionEmpty
            elsewhere={null}
            filters={null}
            layout="inline"
            // Unreachable: with no search, the menu stands here.
            noRecords={t("common.noResults")}
            search={{
              query: toSearchQuery(query),
              onClear: () => onQueryChange(""),
              field: fieldRef,
            }}
          />
        )}
        <ul
          aria-label={t("settings.menu.search")}
          className="flex flex-col gap-1"
          id={listId}
          ref={listRef}
        >
          {answers.map(({ id, label, opens, where }) => {
            const text = (
              <>
                <TruncatedText>{label}</TruncatedText>
                <SettingsAnswerPlace where={where} />
              </>
            );
            if (opens.type === "nothing") {
              return (
                <li className="flex flex-col px-2 py-1.5 text-sm" key={id}>
                  {text}
                </li>
              );
            }
            return (
              <li key={id}>
                {opens.type === "shortcuts" ? (
                  <Button
                    className="h-auto w-full justify-start"
                    onClick={() => {
                      leaveSearch(opens);
                      openShortcuts();
                    }}
                    onKeyDown={onAnswerKeyDown}
                    variant="ghost"
                  >
                    <span className="flex min-w-0 flex-1 flex-col text-start font-normal">
                      {text}
                    </span>
                  </Button>
                ) : (
                  <Link
                    className={ANSWER_CLASS}
                    hash={opens.type === "setting" ? opens.setting : ""}
                    onClick={() => leaveSearch(opens)}
                    onKeyDown={onAnswerKeyDown}
                    to={opens.to}
                  >
                    {text}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      </>
    ) : null,
  });
};
