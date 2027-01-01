import { useDeferredValue, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { compareByLocale } from "@stll/collation";
import { NewTabIcon } from "@stll/ui/icons";
import { resolveMatterColor } from "@stll/ui/matter-colors";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuPopup,
  MenuShortcut,
  MenuTrigger,
} from "@stll/ui/menu";
import { SearchField } from "@stll/ui/search-field";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";
import { cn } from "@stll/ui/utils";

import {
  MatterPickerChevron,
  MatterPickerTriggerPendingContent,
} from "@/components/chat/chat-matter-picker.pending";
import { COMPOSER_LIST_VIEWPORT_CLASS_NAME } from "@/components/chat/composer-submenu-search";
import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { filterMatterPickerItems } from "@/components/matter-picker-search.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { queryView } from "@/lib/query-view.logic";
import { coversAllMatters } from "@/lib/workspaces/all-matters.logic";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

/**
 * Matter context picker rendered in the chat tab header.
 *
 * A chat can draw context from multiple matters at once — Phase D
 * will make this a real boundary on what the AI sees, today it's
 * captured as user intent so the wiring is in place.
 *
 * Built on stella's Menu primitive: scrolling, focus, keyboard nav
 * for free. Multi-select via `closeOnClick={false}` so the popup
 * stays open across toggles. Matters are grouped by client and
 * filterable via the search input at the top — same affordance as
 * the matter list in the app sidebar.
 */

type ChatMatterPickerProps = {
  /** Selected matter ids — full set the chat draws context from. */
  matterIds: string[];
  /** Replace the selected set. */
  onChange: (matterIds: string[]) => void;
};

const NO_CLIENT_KEY = "__no_client__";
// The Menu checkbox item lays out on a `grid-cols-[1rem_1fr]` track, whose
// `1fr` cell keeps `min-width:auto` and so refuses to shrink below its label
// — long matter/client names then overflow the capped popup width and force a
// horizontal scrollbar. Switching the label cell to `minmax(0,1fr)` lets it
// shrink so the inner `truncate` takes effect and only vertical scroll remains.
//
// The checkbox item's own `ps-2` start padding, plus its `1rem`-wide leading
// indicator column (reserved for the checkmark even while unchecked) and
// `gap-2`, together push row content ~32px right of the popup edge — far
// past the search input above, which sits ~19px in (its own container
// padding plus the search box's border and inset). `packages/ui`'s
// `MenuCheckboxItem` isn't ours to change, so trim the padding/gap here down
// to the minimum that still leaves room for the checkmark glyph without
// clipping it against the label that follows.
const TRUNCATING_ITEM_CLASS =
  "grid-cols-[0.75rem_minmax(0,1fr)] gap-1.5 ps-1.5";
type Matter = {
  id: string;
  name: string;
  color: string | null;
  clientKey: string;
  clientLabel: string;
};

type Group = {
  key: string;
  label: string;
  allMatters: Matter[];
  matters: Matter[];
};

type MatterPickerTriggerContentProps =
  | { status: "pending" }
  | {
      status: "ready";
      allSelected: boolean;
      extra: ReactNode;
      selectedMatter: Matter | undefined;
      triggerLabel: string;
    };

const MatterPickerTriggerContent = (props: MatterPickerTriggerContentProps) => {
  let icon: ReactNode;
  let label: ReactNode;
  let extra: ReactNode;

  switch (props.status) {
    case "pending":
      return <MatterPickerTriggerPendingContent />;
    case "ready":
      if (props.allSelected) {
        icon = <MatterIcon className="size-3 shrink-0" variant="all" />;
      } else if (props.selectedMatter) {
        icon = (
          <MatterIcon
            className="size-3 shrink-0"
            matter={props.selectedMatter}
          />
        );
      } else {
        icon = <MatterIcon className="size-3 shrink-0" variant="none" />;
      }
      label = <TruncatedText dir="auto">{props.triggerLabel}</TruncatedText>;
      extra = props.extra;
      break;
    default: {
      props satisfies never;
      return panic("Unhandled matter picker trigger status");
    }
  }

  return (
    <>
      {icon}
      {label}
      {extra}
      <MatterPickerChevron />
    </>
  );
};

type MatterPickerSearchProps = {
  search: string;
  onChange: (search: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  /** Closes the picker: Escape in the field dismisses it, as it always has. */
  onDismiss: () => void;
};

const MatterPickerSearch = ({
  search,
  onChange,
  searchRef,
  onDismiss,
}: MatterPickerSearchProps) => {
  const t = useTranslations();
  return (
    <div className="flex flex-col gap-1.5 border-b px-2 pt-1.5 pb-2">
      <p className="text-foreground text-sm font-semibold">
        {t("inspector.matterPicker.title")}
      </p>
      <p className="text-muted-foreground text-xs leading-snug text-pretty">
        {t("inspector.matterPicker.description")}
      </p>
      <SearchField
        aria-label={t("inspector.matterPicker.searchPlaceholder")}
        clearLabel={t("common.clearSearch")}
        dir={contentDir(search)}
        onKeyDown={(e) => {
          // base-ui's Menu listens for keystrokes (typeahead jumps to
          // items, arrows move focus), which would hijack typing in this
          // field. A plain arrow goes on to the menu, so it moves from the
          // field into its rows (and a miss's Clear search); every other
          // key stays here: typed characters land in the field, a modified
          // arrow edits the selection, and an arrow during composition
          // picks an input-method candidate. Escape closes the picker from
          // inside the field: SearchField would otherwise spend it on
          // clearing a typed query and keep it from the menu.
          if (e.key === "Escape") {
            onDismiss();
            return;
          }
          if (isMenuArrow(e)) {
            return;
          }
          e.stopPropagation();
        }}
        onValueChange={onChange}
        placeholder={t("inspector.matterPicker.searchPlaceholder")}
        ref={searchRef}
        size="sm"
        value={search}
      />
    </div>
  );
};

/** The keys that open a matter in a new tab from its row instead of toggling
 *  it, as on a link: the platform's command key with Enter or a click. */
const OPEN_IN_NEW_TAB_KEYS = "Control+Enter Meta+Enter";
const MIDDLE_BUTTON = 1;

/** A plain arrow, meant for the menu's rows rather than the field's text. */
const isMenuArrow = (event: KeyboardEvent<HTMLInputElement>) =>
  (event.key === "ArrowDown" || event.key === "ArrowUp") &&
  !event.nativeEvent.isComposing &&
  !event.altKey &&
  !event.ctrlKey &&
  !event.metaKey &&
  !event.shiftKey;

/** One matter in the picker: one menu item, so a matter is one arrow-key
 *  stop. A press toggles it; a press with the command key, or a middle
 *  click, opens it in a new tab and leaves it as it was. */
const MatterCheckboxItem = ({
  checked,
  matter,
  onToggle,
}: {
  checked: boolean;
  matter: Matter;
  onToggle: () => void;
}) => {
  const t = useTranslations();
  return (
    <div className="group/matter-row relative">
      <MenuCheckboxItem
        aria-description={t("common.openInNewTab")}
        aria-keyshortcuts={OPEN_IN_NEW_TAB_KEYS}
        checked={checked}
        className={TRUNCATING_ITEM_CLASS}
        closeOnClick={false}
        onAuxClick={(event) => {
          if (event.button === MIDDLE_BUTTON) {
            openIsolatedWindow(`/workspaces/${matter.id}`);
          }
        }}
        // A keyboard press reaches here as the key's event, so the command
        // key counts on Enter as on a click.
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey) {
            openIsolatedWindow(`/workspaces/${matter.id}`);
            return;
          }
          onToggle();
        }}
      >
        <span className="flex min-w-0 items-center gap-2">
          <MatterIcon className="size-3.5 shrink-0" matter={matter} />
          <TruncatedText className="flex-1 text-sm" dir="auto">
            {matter.name}
          </TruncatedText>
          {/* The row's own shortcut, drawn on the highlighted row only, so the
            keyboard way to the new tab is in sight without taking width from
            every name; the item announces it as its key shortcut and says
            what it does. The space
            after it is the link's. */}
          <MenuShortcut
            aria-hidden
            className="hidden group-has-data-highlighted/matter-row:inline-flex"
            keys={["mod", "enter"]}
          />
          <span aria-hidden className="size-6 shrink-0" />
        </span>
      </MenuCheckboxItem>
      {/* The matter's own link, beside the item rather than in it: a pointer
        opens it, middle-clicks it or copies it from its context menu as any
        link. It is no arrow-key stop and is hidden from assistive tech,
        where the item's shortcut opens the same tab. Shown on the row under
        the pointer or keyboard highlight (and on touch), so a long list
        reads as names. No tooltip: its popup would portal pointer events
        through the menu. */}
      <Link
        aria-hidden
        // A press opens the link without focusing it: it is hidden from
        // assistive tech, so focus never lands on it.
        onMouseDown={(event) => {
          event.preventDefault();
        }}
        className="text-muted-foreground hover:text-foreground absolute end-2 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm opacity-0 transition-opacity group-hover/matter-row:opacity-100 group-has-data-highlighted/matter-row:opacity-100 pointer-coarse:opacity-100"
        params={{ workspaceId: matter.id }}
        rel="noreferrer"
        tabIndex={-1}
        target="_blank"
        to="/workspaces/$workspaceId"
      >
        <NewTabIcon aria-hidden className="size-3.5" />
      </Link>
    </div>
  );
};

export const ChatMatterPicker = ({
  matterIds,
  onChange,
}: ChatMatterPickerProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const [search, setSearch] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const deferredSearch = useDeferredValue(search);
  const searchRef = useRef<HTMLInputElement>(null);

  // Cache hit thanks to chat-mention-providers and the app sidebar
  // — the navigation list is already in flight on any workspace
  // page.
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const workspacesView = queryView(
    useQuery(
      workspacesNavigationOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
    ),
  );
  const workspaces =
    workspacesView.type === "items"
      ? workspacesView.items.workspaces
      : undefined;

  const personalLabel = t("workspaces.parties.personalLabel");
  const matters: Matter[] = workspaces
    ? workspaces.map((w) => ({
        id: w.id,
        name: w.name,
        color: w.color,
        clientKey: w.client?.id ?? NO_CLIENT_KEY,
        clientLabel: w.client?.displayName ?? personalLabel,
      }))
    : [];

  const matterById = (() => {
    const map = new Map<string, Matter>();
    for (const m of matters) {
      map.set(m.id, m);
    }
    return map;
  })();

  // Resolve selected ids → records, dropping any the org no longer
  // recognises (matter deleted, permissions changed) so the trigger
  // never shows a phantom name.
  const selected = matterIds
    .map((id) => matterById.get(id))
    .filter((m): m is Matter => m !== undefined);

  const filtered = filterMatterPickerItems({
    getClientLabel: (matter) => matter.clientLabel,
    items: matters,
    query: toSearchQuery(deferredSearch),
  });

  const mattersByClient = (() => {
    const map = new Map<string, Matter[]>();
    for (const m of matters) {
      const clientMatters = map.get(m.clientKey);
      if (clientMatters) {
        clientMatters.push(m);
      } else {
        map.set(m.clientKey, [m]);
      }
    }
    return map;
  })();

  const groups: Group[] = (() => {
    const map = new Map<string, Group>();
    for (const m of filtered) {
      let group = map.get(m.clientKey);
      if (!group) {
        const allMatters = mattersByClient.get(m.clientKey);
        if (!allMatters) {
          panic(`Missing matter group for client ${m.clientKey}`);
        }
        group = {
          key: m.clientKey,
          label: m.clientLabel,
          allMatters,
          matters: [],
        };
        map.set(m.clientKey, group);
      }
      group.matters.push(m);
    }
    const compareLabel = compareByLocale(locale);
    return [...map.values()].toSorted((a, b) => {
      // "Direct" sinks to the bottom; everything else alphabetical
      // by client name so the order is stable across renders.
      if (a.key === NO_CLIENT_KEY) {
        return 1;
      }
      if (b.key === NO_CLIENT_KEY) {
        return -1;
      }
      return compareLabel(a.label, b.label);
    });
  })();

  const allSelected = coversAllMatters({
    count: selected.length,
    total: matters.length,
  });
  const selectedIdSet = new Set(matterIds);
  const triggerLabel = (() => {
    if (workspacesView.type === "error") {
      return t("common.somethingWentWrong");
    }
    if (workspacesView.type === "pending") {
      return t("common.loading");
    }
    if (selected.length === 0) {
      return t("inspector.matterPicker.noMatter");
    }
    if (allSelected) {
      return t("inspector.matterPicker.allMatters");
    }
    return selected[0]?.name ?? t("inspector.matterPicker.noMatter");
  })();
  const extraCount =
    !allSelected && selected.length > 1 ? selected.length - 1 : 0;
  const triggerSwatch = selected[0]
    ? resolveMatterColor(selected[0].id, selected[0].color)
    : null;
  const extraCountStyle = triggerSwatch
    ? {
        backgroundColor: `color-mix(in srgb, ${triggerSwatch} 14%, transparent)`,
        color: triggerSwatch,
      }
    : undefined;

  const toggle = (matterId: string) => {
    if (selectedIdSet.has(matterId)) {
      onChange(matterIds.filter((id) => id !== matterId));
    } else {
      onChange([...matterIds, matterId]);
    }
  };

  const toggleGroup = (group: Group) => {
    const groupIds = group.allMatters.map((m) => m.id);
    const groupIdSet = new Set(groupIds);
    const groupAllSelected = groupIds.every((id) => selectedIdSet.has(id));

    if (groupAllSelected) {
      onChange(matterIds.filter((id) => !groupIdSet.has(id)));
      return;
    }

    const nextMatterIds = [...matterIds];
    for (const matterId of groupIds) {
      if (!selectedIdSet.has(matterId)) {
        nextMatterIds.push(matterId);
      }
    }
    onChange(nextMatterIds);
  };

  return (
    <Menu
      onOpenChange={(open) => {
        setMenuOpen(open);
        if (open) {
          // Defer focus past base-ui's own focus-trap logic so the
          // search input wins over auto-focusing the first item.
          setTimeout(() => searchRef.current?.focus(), 0);
        } else {
          setSearch("");
        }
      }}
      open={menuOpen}
    >
      <MenuTrigger
        appearance="caption"
        className="max-w-[220px] gap-0.5"
        title={
          selected.length > 1
            ? selected.map((m) => m.name).join(", ")
            : triggerLabel
        }
      >
        {workspacesView.type === "pending" ? (
          <MatterPickerTriggerContent status="pending" />
        ) : (
          <MatterPickerTriggerContent
            allSelected={allSelected}
            extra={
              extraCount > 0 ? (
                <span
                  className="bg-muted text-foreground text-3xs rounded-sm px-1 font-medium tabular-nums"
                  style={extraCountStyle}
                >
                  +{format.number(extraCount)}
                </span>
              ) : null
            }
            selectedMatter={selected.at(0)}
            status="ready"
            triggerLabel={triggerLabel}
          />
        )}
      </MenuTrigger>
      <MenuPopup
        align="start"
        className="w-72"
        header={
          <MatterPickerSearch
            onDismiss={() => {
              setMenuOpen(false);
              setSearch("");
            }}
            search={search}
            onChange={setSearch}
            searchRef={searchRef}
          />
        }
        sideOffset={6}
        viewportClassName={COMPOSER_LIST_VIEWPORT_CLASS_NAME}
      >
        <div className="flex flex-col py-1">
          <QueryViewFeedback view={workspacesView} />
          {/* "All matters" sits above the per-matter rows so users
              can scope the chat to the whole org in one click —
              and so chats opened outside any specific matter
              (e.g. /workspaces general view) have an obvious
              default to fall back to. Selecting it replaces the
              picked set with every matter currently visible to
              the user. Toggle off → empty selection. */}
          {workspaces !== undefined && matters.length > 0 && (
            <MenuCheckboxItem
              checked={allSelected}
              className={TRUNCATING_ITEM_CLASS}
              closeOnClick={false}
              onClick={() => {
                if (allSelected) {
                  onChange([]);
                } else {
                  onChange(matters.map((m) => m.id));
                }
              }}
            >
              <span className="flex min-w-0 items-center gap-2">
                <MatterIcon className="size-3.5 shrink-0" variant="all" />
                <TruncatedText className="text-sm font-medium">
                  {t("inspector.matterPicker.allMatters")}
                </TruncatedText>
              </span>
            </MenuCheckboxItem>
          )}
          {(() => {
            if (
              workspacesView.type === "pending" ||
              workspacesView.type === "error"
            ) {
              return null;
            }
            if (groups.length === 0) {
              if (
                workspacesView.type === "items" &&
                workspacesView.refetchError !== undefined
              ) {
                return null;
              }
              return (
                <CollectionEmpty
                  filters={null}
                  layout="menu"
                  noRecords={t("inspector.matterPicker.empty")}
                  search={{
                    // The search the groups answer.
                    query: toSearchQuery(deferredSearch),
                    onClear: () => setSearch(""),
                    field: searchRef,
                  }}
                />
              );
            }
            return groups.map((group) => (
              <MenuGroup key={group.key}>
                <ClientMatterToggle
                  group={group}
                  isSelected={(matterId) => selectedIdSet.has(matterId)}
                  onToggle={() => toggleGroup(group)}
                />
                {group.matters.map((m) => (
                  <MatterCheckboxItem
                    checked={selectedIdSet.has(m.id)}
                    key={m.id}
                    matter={m}
                    onToggle={() => toggle(m.id)}
                  />
                ))}
              </MenuGroup>
            ));
          })()}
        </div>
      </MenuPopup>
    </Menu>
  );
};

type ClientMatterToggleProps = {
  group: Group;
  isSelected: (matterId: string) => boolean;
  onToggle: () => void;
};

const ClientMatterToggle = ({
  group,
  isSelected,
  onToggle,
}: ClientMatterToggleProps) => {
  const format = useFormatter();
  const groupAllSelected = group.allMatters.every((m) => isSelected(m.id));
  const groupSelectedCount = group.allMatters.filter((m) =>
    isSelected(m.id),
  ).length;

  return (
    <MenuCheckboxItem
      checked={groupAllSelected}
      className={cn(
        "text-muted-foreground data-[checked]:text-foreground data-highlighted:text-foreground min-h-7 py-0.5 pe-2 text-xs font-medium sm:text-xs",
        TRUNCATING_ITEM_CLASS,
      )}
      closeOnClick={false}
      onClick={onToggle}
    >
      <span className="flex min-w-0 items-center gap-2">
        <TruncatedText>{group.label}</TruncatedText>
        {groupSelectedCount > 0 && !groupAllSelected && (
          <span className="text-muted-foreground text-3xs ms-auto shrink-0 tabular-nums">
            {format.number(groupSelectedCount)}/
            {format.number(group.allMatters.length)}
          </span>
        )}
      </span>
    </MenuCheckboxItem>
  );
};
