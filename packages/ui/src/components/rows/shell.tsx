import { CheckboxFace } from "../control-face";
import { InlineSkeleton, Skeleton } from "../skeleton";
import type {
  RowsGridSkeletonProps,
  RowsPanelProps,
  RowsSectionProps,
  RowsSkeletonProps,
} from "./contract";
import {
  GRID_COLUMN_LABEL_CLASS,
  GRID_HEADER_CLASS,
  GRID_ROW_CLASS,
  GridCells,
  LabelText,
  LinkRowFrame,
  ROW_BOX_CLASS,
  ROW_DESCRIPTION_TEXT_CLASS,
  ROW_TEXT_CLASS,
  ROW_TITLE_TEXT_CLASS,
  SectionFrame,
} from "./frames";

// The first paint shares the live layout without importing interactive controls.
export const RowsSection = (props: Omit<RowsSectionProps, "action">) => (
  <SectionFrame {...props} action={undefined} />
);
/** A form, or other content that is not a row, on a section's surface. */
export const RowsPanel = ({ children, field }: RowsPanelProps) =>
  field ? (
    <li className={ROW_BOX_CLASS} data-row="" data-slot="rows-field">
      <div className={ROW_TEXT_CLASS}>
        <div className="flex flex-wrap items-center gap-x-2">
          <label
            className="text-foreground text-sm font-medium wrap-anywhere"
            data-slot="rows-title"
            htmlFor={field.controlId}
          >
            <LabelText label={field.title} />
          </label>
          <span
            className="text-muted-foreground text-xs font-medium"
            role="status"
          >
            {field.status}
          </span>
        </div>
        <span
          className="text-muted-foreground text-desc text-pretty wrap-anywhere"
          id={`${field.controlId}-description`}
        >
          <LabelText label={field.description} long />
        </span>
      </div>
      <div className="ms-auto w-64 max-w-full max-sm:w-full">{children}</div>
      {field.error && (
        <p
          className="text-destructive-foreground text-desc basis-full"
          id={`${field.controlId}-error`}
          role="alert"
        >
          {field.error}
        </p>
      )}
    </li>
  ) : (
    <li className="block min-w-0 p-(--rows-inset-x)" data-slot="rows-panel">
      {children}
    </li>
  );

const SKELETON_TITLE = { type: "skeleton" } as const;
const CONTROL_FACE = {
  toggle: "h-5 w-9 rounded-full",
  select: "h-9 w-64 max-sm:w-full sm:h-8",
  button: "h-8 w-24",
};
/** A row's value while it is read. */
export const RowValueSkeleton = () => (
  <span aria-hidden="true" className="flex h-5 items-center">
    <InlineSkeleton className="h-3.5 w-24" />
  </span>
);
export const RowsSkeleton = ({
  title = SKELETON_TITLE,
  description,
  media,
  control,
}: RowsSkeletonProps) => {
  const text = (
    <span className={ROW_TEXT_CLASS}>
      <span className="text-sm font-medium" data-slot="rows-title">
        <LabelText label={title} />
      </span>
      {description !== undefined && (
        <span className="text-muted-foreground text-desc">
          <LabelText label={description} long />
        </span>
      )}
    </span>
  );
  return (
    <li className={ROW_BOX_CLASS} aria-hidden="true" data-slot="rows-skeleton">
      {media && <Skeleton className="size-(--rows-media) rounded-lg" />}
      {control === "link" || control === "value" ? (
        <LinkRowFrame
          value={control === "value" ? <RowValueSkeleton /> : undefined}
        >
          {text}
        </LinkRowFrame>
      ) : (
        <>
          {text}
          {control !== undefined && (
            <Skeleton className={CONTROL_FACE[control]} />
          )}
        </>
      )}
    </li>
  );
};

/** A `RowsGrid` before its data, on the same lines: its boxes are unticked. */
export const RowsGridSkeleton = ({ columns, rows }: RowsGridSkeletonProps) => (
  <SectionFrame>
    <li
      aria-hidden="true"
      className={GRID_HEADER_CLASS}
      data-slot="rows-grid-header"
    >
      <span />
      <GridCells>
        {columns.map((label, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- the columns never reorder
          <span className={GRID_COLUMN_LABEL_CLASS} key={index}>
            <LabelText label={label} />
          </span>
        ))}
      </GridCells>
    </li>
    {rows.map(({ description, title }, row) => (
      // oxlint-disable-next-line react/no-array-index-key -- the rows never reorder
      <li aria-hidden="true" data-slot="grid-row" key={row}>
        <div className={GRID_ROW_CLASS}>
          <span className={ROW_TEXT_CLASS}>
            <span className={ROW_TITLE_TEXT_CLASS}>
              <LabelText label={title} />
            </span>
            {description !== undefined && (
              <span className={ROW_DESCRIPTION_TEXT_CLASS}>
                <LabelText label={description} long />
              </span>
            )}
          </span>
          <GridCells>
            {columns.map((_label, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- the columns never reorder
              <CheckboxFace key={index} />
            ))}
          </GridCells>
        </div>
      </li>
    ))}
  </SectionFrame>
);
