import type { FunctionComponent } from "react";

import { FramePart } from "@/components/frame-part";

import { InspectorTabHeader } from "./inspector-tab-header";
import { InspectorPanelPending } from "./registered-inspector-view";
import type { InspectorViewRenderProps } from "./view-registry";

// The phone sheet covers the page. Back and Close must work even when
// the tab's own module, including its header, could not be loaded.
export const inspectorViewPart = <P,>(
  load: () => Promise<{
    default: FunctionComponent<InspectorViewRenderProps<P>>;
  }>,
) => {
  const View = (props: InspectorViewRenderProps<P>) => (
    <FramePart
      load={load}
      props={props}
      pending={<InspectorPanelPending />}
      place={{
        wrap: (notice) => (
          <div className="bg-background flex h-full min-w-0 flex-1 flex-col">
            <InspectorTabHeader
              label={props.tab.label}
              onClose={props.onClose}
            />
            {notice}
          </div>
        ),
      }}
    />
  );
  return View;
};
