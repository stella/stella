import {
  ButtonFace,
  FaceLabelPending,
  FieldTriggerFace,
  InputFace,
  SearchFieldFace,
  TabsFace,
} from "@stll/ui/control-face";
import { RowsPanel, RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { PendingText } from "@/components/pending-text";

/*
 * The memory panel's pieces in a pending phase (`MemoryPanel`): the tab
 * strip, the composer and the list, at the live panel's geometry. The list's
 * placeholder also stands in while a tab's list loads inside the live panel.
 */

/** The panel's tabs in order, by label; "Mine" opens first. */
export const MEMORY_TABS = [
  { key: "mine", labelKey: "memory.tabs.mine" },
  { key: "firm", labelKey: "memory.tabs.firm" },
  { key: "matter", labelKey: "memory.tabs.matter" },
] as const;

/** A tab's content column under the strip. */
export const MEMORY_TAB_CONTENT_CLASS =
  "flex flex-col gap-(--rows-section-gap) pt-4";

export const MEMORY_FILTERS_CLASS = "flex flex-wrap items-center gap-3";
export const MEMORY_SEARCH_GROUP_CLASS = "min-w-40 flex-1 basis-52";
export const MEMORY_COMPOSER_CLASS = "flex items-start gap-2 max-sm:flex-col";
const MEMORY_KIND_TRIGGER_CLASS = "w-40 shrink-0 max-sm:w-full";

const MEMORY_ROWS_PENDING = Array.from({ length: 3 }, (_, index) => index);

export const MemoryRowsPending = () => (
  <>
    {MEMORY_ROWS_PENDING.map((key) => (
      <RowsSkeleton
        key={key}
        control="button"
        description={{ type: "skeleton" }}
      />
    ))}
  </>
);

/** The composer's face: the kind picker, the text box, the add button. */
const MemoryCreateFormPending = () => (
  <div aria-hidden="true" className="flex w-full flex-col gap-2">
    <div className={MEMORY_COMPOSER_CLASS}>
      <FieldTriggerFace className={MEMORY_KIND_TRIGGER_CLASS}>
        <FaceLabelPending className="w-20" />
      </FieldTriggerFace>
      <InputFace className="min-h-16.5 max-sm:min-h-19.5" />
    </div>
    <ButtonFace className="self-start" size="sm" variant="default">
      <PendingText barClassName="w-8" id="common.add" />
    </ButtonFace>
  </div>
);

/** The view filter's faces: the active view, then the other two. */
const MemoryViewFilterPending = () => (
  <div aria-hidden="true" className="flex flex-wrap gap-2">
    <ButtonFace size="sm" variant="secondary">
      <PendingText barClassName="w-10" id="common.active" />
    </ButtonFace>
    <ButtonFace size="sm" variant="ghost">
      <PendingText barClassName="w-10" id="common.stale" />
    </ButtonFace>
    <ButtonFace size="sm" variant="ghost">
      <PendingText barClassName="w-14" id="memory.views.archived" />
    </ButtonFace>
  </div>
);

/** The panel in its pending phase, on its first tab. */
export const MemoryPanelPending = () => (
  <div className="flex flex-col gap-2">
    <TabsFace
      tabs={MEMORY_TABS.map((tab) => ({
        key: tab.key,
        label: <PendingText barClassName="w-12" id={tab.labelKey} />,
      }))}
    />
    <div className="flex-1">
      <div className={MEMORY_TAB_CONTENT_CLASS}>
        <RowsSection>
          <RowsPanel>
            <MemoryCreateFormPending />
          </RowsPanel>
        </RowsSection>
        <RowsSection>
          <RowsPanel>
            <div className={MEMORY_FILTERS_CLASS}>
              <SearchFieldFace className={MEMORY_SEARCH_GROUP_CLASS}>
                <PendingText
                  barClassName="w-24"
                  id="memory.searchPlaceholder"
                />
              </SearchFieldFace>
              <MemoryViewFilterPending />
            </div>
          </RowsPanel>
          <MemoryRowsPending />
        </RowsSection>
      </div>
    </div>
  </div>
);
