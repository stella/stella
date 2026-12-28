import { useState } from "react";
import type { ReactNode } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import type { ControlSize } from "@stll/ui/control-size";
import { SearchIcon } from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import { MatterOptionLabel } from "@stll/ui/matter-option-label";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  chatActivityByWorkspace,
  selectPinnedThenRecentWorkspaces,
} from "@/components/app-sidebar.logic";
import {
  groupMatterOptions,
  isBrowsingMatters,
  matchesMatterOption,
  MATTER_OPTION_GROUP,
  MATTER_PICKER_RECENT_LIMIT,
} from "@/components/workspaces/matter-combobox.logic";
import type {
  MatterOptionGroup,
  MatterOptionGroupKey,
} from "@/components/workspaces/matter-combobox.logic";
import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import { mergeGroupedChatThreadPages } from "@/features/chat/queries";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { usePinnedStore } from "@/lib/pinned-store";
import { queryView } from "@/lib/query-view.logic";
import {
  workspacesNavigationOptions,
  workspacesWithArchivedOptions,
} from "@/lib/workspaces/queries";

export type MatterOption = {
  clientName: string | null;
  color: string | null;
  id: string;
  name: string;
};

/** A matter from the navigation list, as the combobox offers it. */
export const toMatterOption = (matter: {
  client: { displayName: string } | null;
  color: string | null;
  id: string;
  name: string;
}): MatterOption => ({
  clientName: matter.client?.displayName ?? null,
  color: matter.color,
  id: matter.id,
  name: matter.name,
});

const NO_WORKSPACES: readonly never[] = [];

const GROUP_LABEL = {
  [MATTER_OPTION_GROUP.recent]: "navigation.recents",
  [MATTER_OPTION_GROUP.all]: "inspector.matterPicker.allMatters",
} as const satisfies Record<MatterOptionGroupKey, TranslationKey>;

const PURPOSE = {
  choose: {
    icon: <SearchIcon />,
    placeholder: "common.selectAMatter",
    size: "default",
  },
  narrow: {
    icon: <MatterIcon className="size-4" variant="all" />,
    placeholder: "inspector.matterPicker.allMatters",
    size: "sm",
  },
} as const satisfies Record<
  NonNullable<MatterComboboxProps["purpose"]>,
  { icon: ReactNode; placeholder: TranslationKey; size: ControlSize }
>;

type MatterComboboxProps = {
  popup?: {
    disabled: boolean;
    open: boolean;
    onOpenChange: (open: boolean) => void;
  };
  /**
   * Whose matters to offer. Passed in rather than read from the authenticated
   * user context: the public case-law page has no such context and still opens
   * this control once a reader is signed in.
   */
  activeOrganizationId: string;
  userId: string;
  /** The control's id, so a label outside it can point at the field. */
  id: string;
  /** Archived matters too, for an action that only reads the matter. */
  matters?: "active" | "active-and-archived";
  onChange: (matter: MatterOption | null) => void;
  /**
   * `choose` asks for one matter in a form. `narrow` keeps a page's list to
   * one matter: it sits in the page's toolbar at that row's control height,
   * and without a matter it says that every one is shown.
   */
  purpose?: "choose" | "narrow";
  value: MatterOption | null;
  /** Names the field where no label does. */
  "aria-label"?: string;
};

/**
 * Which matter an action lands in.
 *
 * One control wherever the app asks that question — uploading a document,
 * pinning case law — so the list, the search and the client line read the same
 * everywhere. Filtering is client-side over the navigation list the sidebar
 * already holds, so the popup opens without a round trip. Base UI owns the
 * input text and filters the items it is given, so its empty state appears
 * only when nothing matches. While browsing, the reader's recent matters
 * (pinned first, then by activity, as the sidebar ranks them) lead in their
 * own group; typing collapses the groups into one filtered list.
 */
export const MatterCombobox = ({
  popup,
  activeOrganizationId,
  userId,
  id,
  matters: offered = "active",
  onChange,
  purpose = "choose",
  value,
  "aria-label": ariaLabel,
}: MatterComboboxProps) => {
  const t = useTranslations();
  const [query, setQuery] = useState(value?.name ?? "");
  const pinnedOrder = usePinnedStore((state) => state.pinnedOrder);
  const caller = { organizationId: activeOrganizationId, userId };
  const activeQuery = useQuery({
    ...workspacesNavigationOptions(caller),
    enabled: offered === "active",
  });
  const withArchivedQuery = useQuery({
    ...workspacesWithArchivedOptions(caller),
    enabled: offered === "active-and-archived",
  });
  const {
    data: navigation,
    error,
    isPending,
    refetch,
  } = offered === "active" ? activeQuery : withArchivedQuery;
  // Chat activity only reorders the recent group; without it the group falls
  // back to matter activity, so its failure is not the picker's to show.
  const groupedThreadsQuery = useInfiniteQuery(
    groupedChatThreadsOptions({ activeOrganizationId, userId }),
  );
  const groupedThreadsView = queryView(groupedThreadsQuery);
  const chatHistory =
    groupedThreadsView.type === "items" ? groupedThreadsView.items : undefined;
  const browsing = isBrowsingMatters({
    query,
    selectedName: value?.name ?? null,
  });
  // Base UI copies `items` into its own state whenever the prop's identity
  // changes, so a list rebuilt on every render re-renders the combobox
  // forever. Memoized on the cached query results (stable references) and
  // the pinned order, the list changes only when its inputs do.
  const items = (() => {
    // Nothing to offer until the navigation list has loaded.
    const workspaces =
      navigation === undefined ? NO_WORKSPACES : navigation.workspaces;
    const matters = workspaces.map(toMatterOption);
    if (!browsing) {
      return matters;
    }
    const recentIds = selectPinnedThenRecentWorkspaces({
      chatActivityByWorkspaceId: chatActivityByWorkspace(
        mergeGroupedChatThreadPages(chatHistory?.pages),
      ),
      limit: MATTER_PICKER_RECENT_LIMIT,
      pinnedOrder,
      workspaces,
    }).map((matter) => matter.id);
    return groupMatterOptions({ matters, recentIds });
  })();

  const failure =
    error === null ? null : (
      <div className="flex min-w-0 items-center justify-between gap-2 text-sm">
        <TruncatedText className="text-destructive">
          {t("errors.actionFailed")}
        </TruncatedText>
        <Button
          onClick={() => detached(refetch(), "matter-combobox.retry")}
          size="xs"
          variant="ghost"
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  // A toolbar row has one line: without matters the failure takes the field's
  // place there, so an empty field cannot claim that every matter is shown.
  // Matters read before a failed refresh still work.
  if (purpose === "narrow" && navigation === undefined && failure !== null) {
    return failure;
  }

  return (
    <div className="flex flex-col gap-2">
      <Combobox
        {...popup}
        // While the input still shows the chosen matter's name, Base UI
        // skips the filter and keeps every matter in view.
        // A callback, so the combobox takes its item type from `items`.
        filter={(matter, typed) => matchesMatterOption(matter, typed)}
        isItemEqualToValue={(item, selected) => item.id === selected.id}
        items={items}
        itemToStringLabel={(matter) => matter.name}
        onInputValueChange={setQuery}
        onValueChange={(matter) => onChange(matter)}
        value={value}
      >
        <ComboboxInput
          aria-label={ariaLabel}
          id={id}
          placeholder={t(PURPOSE[purpose].placeholder)}
          showClear={value !== null}
          size={PURPOSE[purpose].size}
          startAddon={
            value === null ? (
              PURPOSE[purpose].icon
            ) : (
              <MatterIcon matter={value} />
            )
          }
          triggerLabel={t("common.showOptions")}
          clearLabel={t("common.clearSelection")}
        />
        <ComboboxPopup>
          <ComboboxList>
            {(entry: MatterOption | MatterOptionGroup<MatterOption>) =>
              "items" in entry ? (
                <ComboboxGroup items={entry.items} key={entry.value}>
                  <ComboboxGroupLabel>
                    {t(GROUP_LABEL[entry.value])}
                  </ComboboxGroupLabel>
                  <ComboboxCollection>
                    {(matter: MatterOption) => (
                      <ComboboxItem key={matter.id} value={matter}>
                        <MatterOptionLabel matter={matter} />
                      </ComboboxItem>
                    )}
                  </ComboboxCollection>
                </ComboboxGroup>
              ) : (
                <ComboboxItem key={entry.id} value={entry}>
                  <MatterOptionLabel matter={entry} />
                </ComboboxItem>
              )
            }
          </ComboboxList>
          {/* While the matters load the list is empty but not "no
              results": the field keeps its height and says so in place. */}
          <ComboboxEmpty>
            {isPending ? t("common.loading") : t("common.noResults")}
          </ComboboxEmpty>
        </ComboboxPopup>
      </Combobox>
      {purpose === "choose" ? failure : null}
    </div>
  );
};
