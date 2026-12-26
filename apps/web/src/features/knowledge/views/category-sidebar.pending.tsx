import type { ReactNode, Ref } from "react";

import { ButtonFace, TabsFace } from "@stll/ui/control-face";
import { PlusIcon } from "@stll/ui/icons";
import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/layout-tokens";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";

/*
 * The category sidebar's shape (./category-sidebar.tsx): its column, the
 * nav, the create row under it and the mobile filter row, with no
 * behaviour, so a section's loading view draws the sidebar it stands in for
 * before any provider mounts.
 */

/** The sidebar's column; the live sidebar makes it scroll. */
export const CategorySidebarFrame = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string | undefined;
}) => (
  <div
    className={cn("flex w-48 shrink-0 flex-col", className)}
    data-slot="category-sidebar"
  >
    {children}
  </div>
);

/** The sidebar's list of filters: all, uncategorized, then the categories. */
export const CategorySidebarNav = ({ children }: { children: ReactNode }) => (
  <nav className="flex-1 p-2">{children}</nav>
);

/** The divider between the fixed filters and the categories. */
export const CategorySidebarDivider = () => <div className="my-1 border-t" />;

/** The create-category row under the nav. */
export const CategorySidebarFooter = ({
  children,
}: {
  children: ReactNode;
}) => <div className="border-t p-2">{children}</div>;

/** The mobile row of filters under the toolbar, in place of the sidebar. It
 *  starts on the toolbar's and the list's edge and is as tall as the toolbar.
 *  The live row slides when it is wider, and fades out where more follows. */
export const CategoryMobileFilterBarFrame = ({
  children,
  rowClassName,
  rowRef,
}: {
  children: ReactNode;
  rowClassName?: string | undefined;
  rowRef?: Ref<HTMLDivElement> | undefined;
}) => (
  <div
    className={cn("flex shrink-0 border-b md:hidden", TOOLBAR_ROW_HEIGHT)}
    data-slot="category-filter-bar"
  >
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1 overflow-hidden px-2",
        rowClassName,
      )}
      ref={rowRef}
    >
      {children}
    </div>
  </div>
);

/** A filter's name, in the type of the search field above the row. */
export const CategoryMobileFilterLabel = ({
  children,
}: {
  children: ReactNode;
}) => <span className="text-base sm:text-xs">{children}</span>;

/** Which fixed filter the section opens on, if any. */
type CategoryPendingSelection = "all" | "uncategorized" | "category";

type CategorySidebarPendingProps = {
  /** The "all" filter's label, as the section names it. */
  allLabel: ReactNode;
  /** The member's role may create categories. */
  canCreate: boolean;
  selection: CategoryPendingSelection;
};

const NavRowFace = ({
  label,
  selected,
}: {
  label: ReactNode;
  selected: boolean;
}) => (
  <div className={cn("rounded-md", selected && "bg-muted")}>
    <ButtonFace size="row" variant="ghost">
      <span className={cn("min-w-0", selected ? "font-medium" : "font-normal")}>
        <TruncatedTextFace>{label}</TruncatedTextFace>
      </span>
    </ButtonFace>
  </div>
);

const CATEGORY_KEYS = ["a", "b", "c"];
const CATEGORY_WIDTHS = ["w-24", "w-20", "w-28"];

const CreateCategoryLabel = () => (
  <PendingText barClassName="w-24" id="common.createCategory" />
);

/** The sidebar while the categories load: the fixed filters and the create
 *  row are there; each category is a bar on its row. */
export const CategorySidebarPending = ({
  allLabel,
  canCreate,
  selection,
}: CategorySidebarPendingProps) => (
  <CategorySidebarFrame>
    <CategorySidebarNav>
      <NavRowFace label={allLabel} selected={selection === "all"} />
      <NavRowFace
        label={<PendingText barClassName="w-20" id="common.uncategorized" />}
        selected={selection === "uncategorized"}
      />
      <CategorySidebarDivider />
      {CATEGORY_KEYS.map((key, index) => (
        <NavRowFace
          key={key}
          label={
            <InlineSkeleton className={cn("h-3", CATEGORY_WIDTHS[index])} />
          }
          selected={false}
        />
      ))}
    </CategorySidebarNav>
    {canCreate && (
      <CategorySidebarFooter>
        <ButtonFace className="w-full justify-start" size="sm" variant="ghost">
          <PlusIcon />
          <CreateCategoryLabel />
        </ButtonFace>
      </CategorySidebarFooter>
    )}
  </CategorySidebarFrame>
);

/** The fixed filters, in the order of the strip. */
const FIXED_SELECTIONS: readonly CategoryPendingSelection[] = [
  "all",
  "uncategorized",
];

/** The mobile filter row while the categories load. */
export const CategoryMobileFilterBarPending = ({
  allLabel,
  canCreate,
  selection,
}: CategorySidebarPendingProps) => (
  <CategoryMobileFilterBarFrame>
    <span className="shrink-0">
      <TabsFace
        activeIndex={FIXED_SELECTIONS.indexOf(selection)}
        size="sm"
        tabs={[
          {
            key: "all",
            label: (
              <CategoryMobileFilterLabel>{allLabel}</CategoryMobileFilterLabel>
            ),
          },
          {
            key: "uncategorized",
            label: (
              <CategoryMobileFilterLabel>
                <PendingText barClassName="w-20" id="common.uncategorized" />
              </CategoryMobileFilterLabel>
            ),
          },
        ]}
      />
    </span>
    {canCreate && (
      <ButtonFace className="shrink-0" size="xs" variant="ghost">
        <PlusIcon />
        <CategoryMobileFilterLabel>
          <CreateCategoryLabel />
        </CategoryMobileFilterLabel>
      </ButtonFace>
    )}
  </CategoryMobileFilterBarFrame>
);
