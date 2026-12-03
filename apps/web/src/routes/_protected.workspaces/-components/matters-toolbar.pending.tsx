import type { ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  SearchFieldFace,
} from "@stll/ui/control-face";
import { LayoutGridIcon, ListIcon } from "@stll/ui/icons";

import {
  CollectionCreateContent,
  CollectionMenuTriggerContent,
  CollectionSortChipContent,
  CollectionSortDirectionIcon,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import type { MattersSortKey } from "@/lib/workspaces/types";
import { MATTERS_SORT_LABEL_KEYS } from "@/routes/_protected.workspaces/-hooks/matters-labels.logic";

type MattersToolbarShellProps = {
  search: ReactNode;
  /** The active or archived matters. */
  status: ReactNode;
  sort: ReactNode;
  /** The grid or table toggle. */
  layout: ReactNode;
  /** "New matter", at the row's end, or nothing. */
  create: ReactNode;
};

/**
 * The matters toolbar's one layout, drawn by both phases: the shared
 * collection row with the status menu, the search field, a rule, the sort
 * menu and the layout toggle, and the create button at the end.
 */
export const MattersToolbarShell = ({
  create,
  layout,
  search,
  sort,
  status,
}: MattersToolbarShellProps) => (
  <CollectionToolbarShell
    create={create}
    search={search}
    slot="matters-toolbar"
    view={
      <>
        {sort}
        {layout}
      </>
    }
    viewSwitch={status}
  />
);

/** The layout toggle's content: the layout it switches to, glyph and name. */
export const MattersLayoutToggleContent = ({
  icon,
  label,
}: {
  icon: ReactNode;
  label: ReactNode;
}) => (
  <>
    {icon}
    <span className="hidden sm:inline">{label}</span>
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
        viewMode: "grid" | "table";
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
          <CollectionCreateContent
            label={<PendingText barClassName="w-16" id="common.newMatter" />}
          />
        </ButtonFace>
      ) : null
    }
    layout={
      <ButtonFace size="xs" variant="ghost">
        {config === undefined ? (
          <MattersLayoutToggleContent
            icon={<FaceLabelPending className="w-3.5" />}
            label={<FaceLabelPending className="w-10" />}
          />
        ) : (
          <MattersLayoutToggleContent
            icon={
              config.viewMode === "grid" ? <ListIcon /> : <LayoutGridIcon />
            }
            label={
              <PendingText
                barClassName="w-10"
                id={
                  config.viewMode === "grid"
                    ? "workspaces.views.layouts.table"
                    : "workspaces.views.layouts.grid"
                }
              />
            }
          />
        )}
      </ButtonFace>
    }
    search={
      <SearchFieldFace
        // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
        className="min-w-0 flex-1 sm:w-64 sm:max-w-[40%] sm:flex-none"
        size="sm"
      >
        <PendingText barClassName="w-16" id="common.search" />
      </SearchFieldFace>
    }
    sort={
      <ButtonFace size="xs" variant="ghost">
        <CollectionSortChipContent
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
