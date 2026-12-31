"use client";

import { useId } from "react";
import type * as React from "react";

import { CircleIcon } from "../icons";
import { cn } from "../lib/utils";
import {
  List,
  ListGroup,
  ListGroupAction,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
} from "./list-shell";
import type { ListGroupTitleTone } from "./list-shell";

/*
 * The pieces every settings page is composed from, on the web and in the
 * desktop app: a section (a title, one quiet line, an optional trailing
 * action) over one surface of hairline-divided rows (`@stll/ui/list-shell`).
 * One option is one row: its title and one secondary line at the start, its
 * control at the end. A form, or anything else that is not a row, sits in a
 * `SettingsPanel` on the same surface. No Base UI and no popup, so a pending
 * view draws the same section and rows the page that loads does.
 */

/** Marks the saved choice when opening an alternative only starts setup. */
export const SettingsSelectionMark = ({
  selected,
  selectedLabel,
}: {
  selected: boolean;
  selectedLabel: string;
}) => (
  <>
    <span
      aria-hidden="true"
      className="grid size-5 shrink-0 place-items-center"
    >
      {selected ? (
        <span className="border-foreground bg-foreground grid size-4 place-items-center rounded-full border-4">
          <span className="bg-background size-1.5 rounded-full" />
        </span>
      ) : (
        <CircleIcon className="text-muted-foreground size-5" />
      )}
    </span>
    {selected && <span className="sr-only">{selectedLabel}</span>}
  </>
);

type SettingsSectionProps = Omit<React.ComponentProps<"section">, "title"> & {
  /** The section's name; none when the page header already names it. */
  title?: React.ReactNode;
  /** One quiet line under the title. */
  description?: React.ReactNode;
  /** A quiet trailing action on the header row (an add or a link). */
  action?: React.ReactNode;
  /** `destructive` names an irreversible section (a danger zone). */
  tone?: ListGroupTitleTone | undefined;
  /** `SettingsRow`s and `SettingsPanel`s. */
  children: React.ReactNode;
};

// A slot filled with `condition && <X />` holds `false` when the condition
// fails; such a slot draws nothing and claims no header space.
const rendersSomething = (node: React.ReactNode): boolean =>
  node !== undefined && node !== null && node !== false;

/** A titled section over one surface of rows. Its name stands a size above
 *  the rows' own, so a page reads as sections first and options second. */
const SettingsSection = ({
  action,
  children,
  description,
  title,
  tone,
  ...props
}: SettingsSectionProps) => {
  const titleId = useId();
  const named = rendersSomething(title);
  const described = rendersSomething(description);
  const acted = rendersSomething(action);
  return (
    <ListGroup aria-labelledby={named ? titleId : undefined} {...props}>
      {(named || described || acted) && (
        <ListGroupHeader className="gap-y-0.5 has-data-[slot=list-group-description]:items-center">
          <ListGroupHeading>
            {named && (
              <ListGroupTitle className="text-base" id={titleId} tone={tone}>
                {title}
              </ListGroupTitle>
            )}
            {described && !named && (
              <ListGroupDescription>{description}</ListGroupDescription>
            )}
          </ListGroupHeading>
          {acted && <ListGroupAction>{action}</ListGroupAction>}
          {/* Under the name and the action, so a phone gives it the line. */}
          {described && named && (
            <ListGroupDescription className="basis-full">
              {description}
            </ListGroupDescription>
          )}
        </ListGroupHeader>
      )}
      <List>{children}</List>
    </ListGroup>
  );
};

/**
 * A row's ids: the control points at `label` and `description` for its name
 * and its description, and takes `control` as its own id in a label row.
 */
const settingsRowIds = (id: string) => ({
  control: `${id}-control`,
  description: `${id}-description`,
  label: `${id}-label`,
});

/** How far a row sits in: a `nested` row refines the row above it. */
type SettingsRowDepth = "top" | "nested";

const ROW_DEPTH_CLASS = {
  nested: "ps-10",
  top: "ps-4",
} as const satisfies Record<SettingsRowDepth, string>;

/**
 * Where a row's footer starts when the row has media: at its title's edge,
 * past the 32px tile and the row's 12px gap, so every line of the row's
 * text shares one start edge.
 */
const FOOTER_PAST_MEDIA_CLASS = {
  nested: "ps-21",
  top: "ps-15",
} as const satisfies Record<SettingsRowDepth, string>;

/**
 * In a narrow window, a field or picker takes its own line by default.
 * A short value or chooser stays beside its name when it fits. Use fill
 * for a group that always needs a full line, such as an ID with Copy.
 */
// Keep the original end option for callers that request it explicitly.
type SettingsRowControl = "field" | "value" | "fill" | "end";

const FIELD_FILLS_CLASS =
  "max-sm:has-[[data-slot=select-trigger],input:not([type=checkbox],[type=radio],[type=file])]:w-full max-sm:has-[[data-slot=select-trigger],input:not([type=checkbox],[type=radio],[type=file])]:*:first:min-w-24 max-sm:has-[[data-slot=select-trigger],input:not([type=checkbox],[type=radio],[type=file])]:*:first:flex-1";

const ROW_CONTROL_CLASS = {
  field: FIELD_FILLS_CLASS,
  end: FIELD_FILLS_CLASS,
  value: "",
  // The first part keeps a readable width; actions with no room wrap.
  fill: "max-sm:w-full max-sm:*:first:min-w-24 max-sm:*:first:flex-1",
} as const satisfies Record<SettingsRowControl, string>;

/**
 * What a press on the row's text does. `label`: the text is the label of
 * the control whose id is `settingsRowIds(id).control` (a switch or a
 * checkbox), so a press on it flips the control. The text, not the whole
 * row, is the label: a label wrapped around the control would hand a press
 * on the control to it a second time where the label's default action runs
 * before the control's own handler cancels it.
 */
type SettingsRowInteraction =
  | { interaction?: "none" | undefined; id?: string | undefined }
  | { interaction: "label"; id: string };

// A row too narrow for its text and its control wraps the control under the
// text rather than squeezing the text.
const SETTINGS_ROW_BOX_CLASS =
  "flex min-h-14 w-full flex-wrap items-center gap-x-3 gap-y-2 py-2.5 pe-4 text-start";

type SettingsRowProps = SettingsRowInteraction & {
  /** A 32px tile before the title (`ListItemMedia`). */
  media?: React.ReactNode;
  title: React.ReactNode;
  /** One secondary line under the title. */
  description?: React.ReactNode;
  /** The trailing control, value, status or link. */
  children?: React.ReactNode;
  control?: SettingsRowControl | undefined;
  /** Under the row and inside it, without a divider: a warning or an error
   *  about this row's value. */
  footer?: React.ReactNode;
  depth?: SettingsRowDepth | undefined;
  /** Shown dimmed: its control is disabled until something else allows it. */
  disabled?: boolean | undefined;
  /**
   * The name a settings link uses to bring this row into view: set as
   * `data-settings-target`, the row can take focus from script, and it is
   * marked while `data-highlighted` is set on it.
   */
  target?: string | undefined;
};

/** One option: media, title and secondary line, then its control. */
const SettingsRow = (props: SettingsRowProps) => {
  const {
    children,
    control = "field",
    depth = "top",
    description,
    disabled = false,
    footer,
    id,
    media,
    target,
    title,
  } = props;
  const ids = id === undefined ? undefined : settingsRowIds(id);
  const controlId =
    props.interaction === "label" ? settingsRowIds(props.id).control : null;
  // `dir="auto"` aligns a line by its own language; hugging the line keeps a
  // Latin name at the row's start edge in a right-to-left interface.
  const described = rendersSomething(description);
  const text = (
    <>
      <span
        className="text-foreground max-w-full self-start text-sm font-medium text-pretty wrap-break-word [&_[data-slot=dotted-detail]]:text-inherit"
        data-slot="settings-row-title"
        dir="auto"
        id={ids?.label}
      >
        {title}
      </span>
      {described && (
        <span
          className="text-muted-foreground max-w-full self-start text-xs text-pretty wrap-break-word"
          data-slot="settings-row-description"
          dir="auto"
          id={ids?.description}
        >
          {description}
        </span>
      )}
    </>
  );
  const hasControl = rendersSomething(children);
  const field = hasControl && (control === "field" || control === "end");
  const textClass = cn(
    "flex min-w-48 flex-1 basis-48 flex-col justify-center gap-0.5 self-stretch",
    field &&
      "in-[[data-slot=settings-page]]:min-w-24 in-[[data-slot=settings-page]]:has-[+[data-slot=settings-row-control]_[data-slot=select-trigger]]:basis-24",
    // A title alone needs less room, so a short action stays on its line.
    !described &&
      (control === "value" && rendersSomething(footer)
        ? "max-sm:min-w-24 max-sm:basis-24"
        : "max-sm:min-w-32 max-sm:basis-32"),
    disabled && "opacity-64",
  );
  return (
    <li
      className="data-highlighted:bg-muted flex min-w-0 flex-col outline-none"
      data-disabled={disabled ? "" : undefined}
      data-settings-target={target}
      data-slot="settings-row"
      tabIndex={target === undefined ? undefined : -1}
    >
      <div
        className={cn(
          SETTINGS_ROW_BOX_CLASS,
          ROW_DEPTH_CLASS[depth],
          // A desktop sidebar can leave a narrow row even in a wide window.
          // Keep the picker beside its name, including a microphone with Test.
          field &&
            "in-[[data-slot=settings-page]]:has-[[data-slot=select-trigger],[data-slot=combobox-input],[data-slot=toggle-group]]:flex-nowrap",
          controlId !== null &&
            "has-[label:hover]:bg-muted-subtle has-data-disabled:has-[label:hover]:bg-transparent",
        )}
      >
        {media}
        {controlId === null ? (
          <span className={textClass}>{text}</span>
        ) : (
          <label
            className={cn(
              textClass,
              "cursor-pointer in-[li:has([data-disabled])]:cursor-not-allowed",
            )}
            htmlFor={controlId}
          >
            {text}
          </label>
        )}
        {hasControl && (
          <span
            className={cn(
              "ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2",
              field &&
                "in-[[data-slot=settings-page]]:shrink in-[[data-slot=settings-page]]:has-[[data-slot=select-trigger]]:min-w-0",
              ROW_CONTROL_CLASS[control],
            )}
            data-slot="settings-row-control"
          >
            {children}
          </span>
        )}
      </div>
      {rendersSomething(footer) && (
        <div
          className={cn(
            "pe-4 pb-3 empty:hidden",
            rendersSomething(media)
              ? FOOTER_PAST_MEDIA_CLASS[depth]
              : ROW_DEPTH_CLASS[depth],
          )}
        >
          {footer}
        </div>
      )}
    </li>
  );
};

/** How a panel's content sits on the surface. `flush`: the content lays out
 *  its own rows edge to edge. */
type SettingsPanelInset = "padded" | "flush";

/**
 * A form, or other content that is not a row, on a section's surface. The
 * panel owns its inset; the content lays itself out inside it.
 */
const SettingsPanel = ({
  inset = "padded",
  ...props
}: Omit<React.ComponentProps<"li">, "className"> & {
  inset?: SettingsPanelInset | undefined;
}) => (
  <li
    data-slot="settings-panel"
    {...props}
    className={cn("block min-w-0", inset === "padded" && "p-4")}
  />
);

export { SettingsPanel, SettingsRow, settingsRowIds, SettingsSection };
export type { SettingsRowDepth, SettingsRowInteraction };
