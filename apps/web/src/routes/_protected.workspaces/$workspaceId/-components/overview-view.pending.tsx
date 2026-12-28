import { FaceLabelPending } from "@stll/ui/control-face";
import {
  List,
  ListGroup,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitlePending,
  ListItemSkeleton,
} from "@stll/ui/list-shell";

/** The overview's page: its own scroll column, sized to the view's body. */
export const OVERVIEW_VIEW_CLASS =
  "@container/overview flex flex-1 flex-col gap-8 overflow-y-auto px-4 py-6 tabular-nums sm:px-8 sm:py-8";

export const OVERVIEW_GRID_CLASS = "grid min-w-0 grid-cols-1 gap-8";

/** The hours stand beside the work once there is room for both, and the two
 *  sides end on one line: the shorter one's last list fills the difference. */
export const OVERVIEW_GRID_WITH_TIME_CLASS =
  "@4xl/overview:grid-cols-[minmax(0,1fr)_22rem]";

/**
 * The overview before its data: the agenda's list. What stands beside and
 * below it depends on reads still in flight, so it joins once they load.
 */
export const OverviewViewPending = () => (
  <div aria-hidden="true" className={OVERVIEW_VIEW_CLASS}>
    <ListGroup>
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitlePending />
        </ListGroupHeading>
        <FaceLabelPending className="h-7 w-14" />
      </ListGroupHeader>
      <List>
        {[0, 1, 2].map((index) => (
          <ListItemSkeleton index={index} key={index} media trailing="text" />
        ))}
      </List>
    </ListGroup>
  </div>
);
