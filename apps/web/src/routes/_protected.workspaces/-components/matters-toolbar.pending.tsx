import type { ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  SearchFieldFace,
} from "@stll/ui/control-face";
import {
  ArrowUpDownIcon,
  ListTreeIcon,
  PlusIcon,
  Settings2Icon,
} from "@stll/ui/icons";

import {
  CollectionMenuTriggerContent,
  CollectionSortDirectionIcon,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import type { MattersSortKey } from "@/lib/workspaces/types";
import { MATTERS_SORT_LABEL_KEYS } from "@/lib/workspaces/types";

type MattersToolbarShellProps = {
  search: ReactNode;
  queryChip?: ReactNode;
  /** The active or archived matters. */
  status: ReactNode;
  sort: ReactNode;
  /** Grouping and view settings. */
  layout: ReactNode;
  grouping: ReactNode;
  /** "New matter", at the row's end, or nothing. */
  create: ReactNode;
};

/**
 * The matters toolbar's one layout, drawn by both phases: the shared
 * collection row with the status menu, the search field, a rule, sort, grouping and View, and the create button at the end.
 */
export const MattersToolbarShell = ({
  create,
  layout,
  grouping,
  search,
  queryChip,
  sort,
  status,
}: MattersToolbarShellProps) => (
  <div className="group/matters @container/matters relative">
    <CollectionToolbarShell
      create={create}
      search={
        <div className="@max-lg/matters:focus-within:bg-background flex w-9 min-w-0 items-center @max-lg/matters:focus-within:absolute @max-lg/matters:focus-within:inset-0 @max-lg/matters:focus-within:z-20 @max-lg/matters:focus-within:w-auto @max-lg/matters:focus-within:px-2 @lg/matters:w-52">
          {search}
        </div>
      }
      slot="matters-toolbar"
      view={
        <>
          {sort}
          {grouping}
          {layout}
        </>
      }
      viewSwitch={status}
    />
    {queryChip}
  </div>
);

/** A view control keeps its icon at phone width. */
export const MatterViewControlContent = ({
  icon,
  label,
}: {
  icon: ReactNode;
  label: ReactNode;
}) => (
  <>
    {icon}
    <span className="hidden @5xl/matters:inline">{label}</span>
  </>
);

export const MatterSortContent = ({
  direction,
  label,
}: {
  direction: ReactNode;
  label: ReactNode;
}) => (
  <>
    <ArrowUpDownIcon />
    <span className="hidden items-center gap-1 @5xl/matters:inline-flex">
      {label}
      {direction}
    </span>
  </>
);

type MattersToolbarFaceProps = {
  /** The status the address names. */
  archived: boolean;
  /**
   * The member's toolbar settings, `undefined` while this browser's copy is
   * not read yet (the server's paint and the hydration pass): bars stand
   * where the sort and the layout go.
   */
  config:
    | {
        sortKey: MattersSortKey;
        sortDesc: boolean;
        groupBy: "client" | "none";
      }
    | undefined;
  /** Whether the loaded toolbar will offer "New matter". */
  canCreate: boolean;
};

/**
 * The matters toolbar before the page has loaded: every control in its face,
 * at its place in the row.
 */
export const MattersToolbarFace = ({
  archived,
  canCreate,
  config,
}: MattersToolbarFaceProps) => (
  <MattersToolbarShell
    create={
      canCreate ? (
        <ButtonFace size="xs" variant="default">
          <MatterViewControlContent
            icon={<PlusIcon />}
            label={<PendingText barClassName="w-16" id="common.newMatter" />}
          />
        </ButtonFace>
      ) : null
    }
    grouping={
      <ButtonFace size="xs" variant="ghost">
        <MatterViewControlContent
          icon={<ListTreeIcon />}
          label={
            config === undefined ? (
              <FaceLabelPending className="w-16" />
            ) : (
              <PendingText
                barClassName="w-16"
                id={
                  config.groupBy === "none"
                    ? "workspaces.noGrouping"
                    : "workspaces.byClient"
                }
              />
            )
          }
        />
      </ButtonFace>
    }
    layout={
      <ButtonFace size="xs" variant="ghost">
        <MatterViewControlContent
          icon={<Settings2Icon />}
          label={<PendingText barClassName="w-10" id="workspaces.views.view" />}
        />
      </ButtonFace>
    }
    search={
      <SearchFieldFace className="w-full min-w-0" size="sm">
        <span className="hidden @lg/matters:inline">
          <PendingText barClassName="w-16" id="common.search" />
        </span>
      </SearchFieldFace>
    }
    sort={
      <ButtonFace size="xs" variant="ghost">
        <MatterSortContent
          direction={
            config === undefined ? (
              <FaceLabelPending className="w-3" />
            ) : (
              <CollectionSortDirectionIcon desc={config.sortDesc} />
            )
          }
          label={
            config === undefined ? (
              <FaceLabelPending className="w-14" />
            ) : (
              <PendingText
                barClassName="w-14"
                id={MATTERS_SORT_LABEL_KEYS[config.sortKey]}
              />
            )
          }
        />
      </ButtonFace>
    }
    status={
      <ButtonFace size="xs" variant="ghost">
        <CollectionMenuTriggerContent
          label={
            <PendingText
              barClassName="w-12"
              id={archived ? "memory.views.archived" : "common.active"}
            />
          }
        />
      </ButtonFace>
    }
  />
);
