// The template list's shape: light presentational pieces only (a
// pending-safe module, see .oxlint-plugins/route-pending-component-policy.json),
// so the pending views draw them before any provider mounts.

import type { ReactNode } from "react";

import {
  ButtonFace,
  SearchFieldFace,
  SegmentedIconToggleFace,
} from "@stll/ui/control-face";
import { Rows2Icon, Rows3Icon, UploadIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import {
  CollectionCreateContent,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import {
  CategoryMobileFilterBarPending,
  CategorySidebarPending,
} from "@/features/knowledge/views/category-sidebar.pending";
import type { TemplateDensity } from "@/features/knowledge/views/templates/templates-seam";

/** The density toggle's two options, in its order. */
export const TEMPLATE_DENSITY_OPTIONS = [
  { value: "compact", icon: Rows3Icon },
  { value: "comfortable", icon: Rows2Icon },
] as const satisfies readonly { value: TemplateDensity; icon: unknown }[];

/** A template row's padding and alignment, per density. */
export const TEMPLATE_ROW_SPACING = {
  compact: "items-center py-2",
  comfortable: "items-start py-3",
} as const satisfies Record<TemplateDensity, string>;

/** The list's toolbar row, for both phases. */
export const TEMPLATE_TOOLBAR_SLOT = "templates-toolbar";

/** The bar above names the page, so its heading is only spoken. */
export const TemplateListHeading = () => (
  <h1 className="sr-only">
    <PendingText barClassName="w-20" id="knowledge.sections.templates.title" />
  </h1>
);

/** The import button's content: the glyph, and its name in a wide row. */
export const TemplateImportContent = ({ label }: { label: ReactNode }) => (
  <>
    <UploadIcon />
    <span className="hidden @xl/collection-toolbar:inline">{label}</span>
  </>
);

/**
 * Which chrome a loaded list renders: the member library's category sidebar,
 * mobile filter row and toolbar, or the public catalogue's bare list.
 */
export const TEMPLATE_LIST_LAYOUT = {
  library: "library",
  catalogue: "catalogue",
} as const;
export type TemplateListLayout =
  (typeof TEMPLATE_LIST_LAYOUT)[keyof typeof TEMPLATE_LIST_LAYOUT];

const ALL_TEMPLATES_LABEL = (
  <PendingText barClassName="w-24" id="templates.allTemplates" />
);
const TEMPLATE_ROW_KEYS = ["a", "b", "c", "d", "e", "f"];

/** The list's rows before their templates. */
export const TemplateRowsPending = ({
  density,
  hasCategory,
}: {
  density: TemplateDensity;
  /** A library's rows say their category; a catalogue's have none. */
  hasCategory: boolean;
}) => (
  // A placeholder of the list's geometry: nothing in it scrolls.
  <ul aria-hidden="true" className="flex-1 divide-y overflow-hidden">
    {TEMPLATE_ROW_KEYS.map((key) => (
      <li
        className={cn("flex gap-3 px-2 md:px-4", TEMPLATE_ROW_SPACING[density])}
        key={key}
      >
        <div
          className={cn(
            "flex min-w-0 flex-1 gap-2",
            density === "compact" ? "items-baseline" : "flex-col gap-1",
          )}
        >
          <Skeleton
            className={cn(
              "w-48 max-w-full",
              density === "compact" ? "h-5" : "h-6",
            )}
          />
          {/* The category, and in comfortable rows the guidance line:
                catalogue rows carry neither, so they never render it. */}
          {hasCategory && <Skeleton className="h-4 w-32 max-w-full" />}
          {density === "comfortable" && (
            <Skeleton className="h-4 w-40 max-w-full" />
          )}
        </div>
        {/* The row's controls, which set how tall a compact row is. */}
        <span className="flex h-6 shrink-0 items-center">
          <Skeleton className="size-5 rounded-full" />
        </span>
      </li>
    ))}
  </ul>
);

// Mirrors the template list (the category sidebar, the list pane with its
// search, density and create toolbar, and divided rows) so the page
// keeps its shape while templates load; only the values fade in. The caller
// passes the density: the loaded list's reads the presentation preference, a
// route's pending view (drawn before any provider) the default.
export const TemplateListPending = ({
  canCreate = false,
  density = "compact",
  layout,
}: {
  /** The library's create actions are the member's to take. */
  canCreate?: boolean | undefined;
  density?: TemplateDensity | undefined;
  layout: TemplateListLayout;
}) => {
  const hasLibraryChrome = layout === TEMPLATE_LIST_LAYOUT.library;
  return (
    <div
      aria-hidden="true"
      className="flex min-h-0 flex-1 flex-col md:flex-row"
    >
      {hasLibraryChrome && (
        <div className="hidden md:contents">
          <CategorySidebarPending
            allLabel={ALL_TEMPLATES_LABEL}
            canCreate={canCreate}
            selection="all"
          />
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col md:border-s">
        <TemplateListHeading />
        <CollectionToolbarShell
          create={
            hasLibraryChrome &&
            canCreate && (
              <>
                <ButtonFace size="xs" variant="outline">
                  <TemplateImportContent
                    label={
                      <PendingText
                        barClassName="w-32"
                        id="templates.importFromDocument"
                      />
                    }
                  />
                </ButtonFace>
                <ButtonFace size="xs" variant="default">
                  <CollectionCreateContent
                    label={
                      <PendingText
                        barClassName="w-20"
                        id="templates.newTemplate"
                      />
                    }
                  />
                </ButtonFace>
              </>
            )
          }
          search={
            <SearchFieldFace
              // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
              className="min-w-0 flex-1 @2xl/collection-toolbar:w-64 @2xl/collection-toolbar:flex-none"
              size="sm"
            >
              <PendingText barClassName="w-24" id="templates.searchTemplates" />
            </SearchFieldFace>
          }
          slot={TEMPLATE_TOOLBAR_SLOT}
          view={
            <SegmentedIconToggleFace
              options={TEMPLATE_DENSITY_OPTIONS}
              value={density}
            />
          }
        />

        {hasLibraryChrome && (
          <CategoryMobileFilterBarPending
            allLabel={ALL_TEMPLATES_LABEL}
            canCreate={canCreate}
            selection="all"
          />
        )}
        <TemplateRowsPending density={density} hasCategory={hasLibraryChrome} />
      </div>
    </div>
  );
};
