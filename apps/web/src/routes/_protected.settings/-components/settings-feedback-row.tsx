import { SettingsPanel } from "@stll/ui/settings";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { QueryView } from "@/lib/query-view.logic";

/** A failed read's line and retry as a row of the section it belongs to;
 *  nothing while the read is fine or on its way. */
export const SettingsFeedbackRow = <TData, TError>({
  view,
}: {
  view: QueryView<TData, TError>;
}) =>
  view.type === "error" ||
  (view.type === "items" && view.refetchError !== undefined) ? (
    <SettingsPanel>
      <QueryViewFeedback view={view} />
    </SettingsPanel>
  ) : null;
