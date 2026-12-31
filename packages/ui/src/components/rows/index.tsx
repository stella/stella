"use client";

/*
 * The row language, DOM renderer: web and desktop. One shape on both; the
 * desktop app is only more compact, through the density tokens in
 * ./rows.css that its root selects with `data-density="compact"`. Every
 * component's props come from ./contract.ts and take no `className` or
 * `style`: callers choose content, this module owns layout.
 */

import { createContext, use, useId, useMemo, useState } from "react";
import type * as React from "react";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { panic } from "better-result";

import { ChevronDownIcon, PencilIcon } from "../../icons";
import { getInitials } from "../../lib/initials";
import { cn } from "../../lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "../avatar";
import { Badge } from "../badge";
import { Button } from "../button";
import { Checkbox } from "../checkbox";
import { DestructiveConfirmDialog } from "../destructive-confirm-dialog";
import { Input } from "../input";
import { Kbd } from "../kbd";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../menu";
import {
  Popover,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../select";
import { Switch } from "../switch";
import { ToggleGroup, ToggleGroupItem } from "../toggle-group";
import type {
  ActionRowProps,
  GridRowProps,
  ItemRowProps,
  LinkRowProps,
  RowAction,
  RowBaseProps,
  RowMedia,
  RowsEmptyProps,
  RowsGridColumn,
  RowsGridProps,
  RowsSectionProps,
  RowsSummaryProps,
  RowState,
  RowStatus,
  RowStatusTone,
  SelectRowProps,
  ShortcutRowProps,
  TextFieldRowProps,
  ToggleRowProps,
} from "./contract";
import {
  LinkRowFrame,
  ROW_BOX_CLASS,
  ROW_TEXT_CLASS,
  SectionFrame,
} from "./frames";
import { RowsPanel } from "./shell";

/* ── Page and section ────────────────────────────────────────────────────── */

const RowsSection = ({ action, ...props }: RowsSectionProps) => (
  <SectionFrame
    {...props}
    action={
      action === undefined ? undefined : (
        <ActionControl action={action} placement="section" />
      )
    }
  />
);
const SUMMARY_DOT_CLASS = {
  attention: "bg-warning",
  failure: "bg-destructive",
  inactive: "bg-foreground-disabled",
  ok: "bg-success",
} as const satisfies Record<RowStatusTone, string>;

const SUMMARY_DETAIL_CLASS = {
  attention: "text-warning-foreground",
  failure: "text-destructive-foreground",
  inactive: "text-muted-foreground",
  ok: "text-muted-foreground",
} as const satisfies Record<RowStatusTone, string>;

/** Three states at a glance on one hairline-divided surface: three columns
 *  or one, never two plus one. Only where it adds what the rows below do not
 *  say; a single status is an ordinary row. */
const RowsSummary = ({ items, label }: RowsSummaryProps) => (
  <section
    aria-label={label}
    className="bg-card ring-border @container overflow-hidden rounded-xl shadow-xs/5 ring-1"
    data-slot="rows-summary"
  >
    <ul className="divide-border grid grid-cols-1 divide-y @xl:grid-cols-3 @xl:divide-x @xl:divide-y-0">
      {items.map((item) => {
        const body = (
          <>
            <span className="text-foreground flex items-center gap-2 text-sm font-semibold">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  SUMMARY_DOT_CLASS[item.tone],
                )}
              />
              {item.title}
            </span>
            {item.detail !== undefined && (
              <span
                className={cn(
                  "text-desc ps-3.5 text-pretty",
                  SUMMARY_DETAIL_CLASS[item.tone],
                )}
              >
                {item.detail}
              </span>
            )}
          </>
        );
        const cell =
          "flex min-w-0 flex-col gap-1 px-(--rows-inset-x) py-(--rows-inset-y)";
        return (
          <li className="flex" key={item.title}>
            {item.href === undefined ? (
              <span className={cell}>{body}</span>
            ) : (
              <a
                className={cn(
                  cell,
                  "hover:bg-muted-subtle focus-visible:ring-ring w-full outline-none focus-visible:ring-2 focus-visible:ring-inset",
                )}
                href={item.href}
              >
                {body}
              </a>
            )}
          </li>
        );
      })}
    </ul>
  </section>
);

/* ── Row pieces ──────────────────────────────────────────────────────────── */

const LeadingMedia = ({ media }: { media: RowMedia }) => (
  <span data-slot="rows-media" className="shrink-0">
    <Media media={media} />
  </span>
);

const Media = ({ media }: { media: RowMedia }) => {
  switch (media.type) {
    case "avatar":
      return (
        <Avatar className="size-(--rows-media) shrink-0">
          {media.imageUrl !== undefined && (
            <AvatarImage alt="" src={media.imageUrl} />
          )}
          <AvatarFallback className="text-xs font-medium">
            {getInitials(media.name)}
          </AvatarFallback>
        </Avatar>
      );
    case "mark":
    case "icon": {
      const Icon = media.icon;
      return (
        <span
          aria-hidden="true"
          className="bg-muted text-muted-foreground grid size-(--rows-media) shrink-0 place-items-center rounded-lg outline-1 -outline-offset-1 outline-black/5 dark:outline-white/10"
        >
          <Icon className="size-4" />
        </span>
      );
    }
    case "image":
      return (
        <img
          alt={media.alt}
          className="size-(--rows-media) shrink-0 rounded-lg object-contain"
          src={media.src}
        />
      );
    default:
      media satisfies never;
      return panic("Unknown row media");
  }
};

const STATUS_DOT_CLASS = SUMMARY_DOT_CLASS;

const Status = ({ status }: { status: RowStatus }) => (
  <span
    className="text-muted-foreground inline-flex items-center gap-1.5 text-xs font-medium text-pretty wrap-anywhere"
    data-slot="rows-status"
    data-tone={status.tone}
  >
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        STATUS_DOT_CLASS[status.tone],
      )}
    />
    {status.label}
  </span>
);

type TextProps = {
  link?: ItemRowProps["link"];
  wholeLink?: boolean | undefined;
  controlId?: string | undefined;
  title: string;
  titleId: string;
  description?: string | undefined;
  descriptionId: string;
  help?: RowBaseProps["help"];
  badge?: string | undefined;
  state: RowState;
};

/** Title (and badge) over one description line, with help on press. */
const RowText = ({
  link,
  controlId,
  wholeLink,
  badge,
  description,
  descriptionId,
  help,
  state,
  title,
  titleId,
}: TextProps) => (
  <span
    className={cn(ROW_TEXT_CLASS, state.type === "disabled" && "opacity-64")}
  >
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span
        className="text-foreground min-w-0 text-sm font-medium text-pretty wrap-anywhere whitespace-pre-wrap"
        data-slot="rows-title"
        dir="auto"
        id={titleId}
      >
        {controlId !== undefined && <label htmlFor={controlId}>{title}</label>}
        {controlId === undefined && link === undefined && title}
        {controlId === undefined && link !== undefined && (
          <a
            href={link.href}
            onClick={link.onClick}
            className={cn(
              "hover:underline",
              wholeLink && "after:absolute after:inset-0",
            )}
          >
            {title}
          </a>
        )}
      </span>
      {badge !== undefined && (
        <Badge size="xs" tone="neutral">
          {badge}
        </Badge>
      )}
    </span>
    {(description !== undefined || help !== undefined) && (
      <span
        className="text-muted-foreground text-desc text-pretty wrap-anywhere whitespace-pre-line"
        dir="auto"
        id={descriptionId}
      >
        {controlId !== undefined && help === undefined ? (
          <label htmlFor={controlId}>{description}</label>
        ) : (
          description
        )}
        {help !== undefined && (
          <>
            {description === undefined ? null : " "}
            <Popover
              onOpenChange={
                help.type === "image" ? help.onOpenChange : undefined
              }
            >
              <PopoverTrigger
                openOnHover={help.type === "image"}
                delay={150}
                render={<Button size="inline" variant="link" />}
              >
                {help.label}
              </PopoverTrigger>
              <PopoverPopup
                // An image help shows no heading; its title names the popup.
                aria-label={help.type === "image" ? help.title : undefined}
                className="w-80"
              >
                <span className="flex flex-col gap-1.5">
                  {help.type !== "image" && (
                    <PopoverTitle render={<span />} size="sm">
                      {help.title}
                    </PopoverTitle>
                  )}
                  {help.type === "image" && help.src === undefined && (
                    <span className="bg-muted aspect-2/1 rounded-lg" />
                  )}
                  {help.type === "image" && help.src !== undefined && (
                    <img
                      alt={help.title}
                      src={help.src}
                      className="aspect-2/1 w-full rounded-lg object-cover"
                    />
                  )}
                  <span className="text-muted-foreground text-desc text-pretty">
                    {help.content}
                  </span>
                </span>
              </PopoverPopup>
            </Popover>
          </>
        )}
      </span>
    )}
  </span>
);

/** What a disabled or failed row says about itself, inline under it. */
const StateLine = ({ state }: { state: RowState }) => {
  switch (state.type) {
    case "disabled":
      return (
        <p className="text-muted-foreground text-desc basis-full text-pretty">
          {state.reason}
        </p>
      );
    case "error":
      return (
        <span className="flex basis-full flex-wrap items-center justify-between gap-2">
          <p
            className="text-destructive-foreground text-desc text-pretty"
            role="alert"
          >
            {state.message}
          </p>
          {state.recovery !== undefined && (
            <Button
              onClick={state.recovery.onRecover}
              size="sm"
              variant="outline"
            >
              {state.recovery.label}
            </Button>
          )}
        </span>
      );
    case "pending":
    case "ready":
      return null;
    default:
      state satisfies never;
      return panic("Unknown row state");
  }
};

const rowDisabledReason = (state: RowState) =>
  state.type === "disabled" || state.type === "pending"
    ? state.reason
    : undefined;

const READY: RowState = { type: "ready" };

const useRowIds = () => {
  const id = useId();
  return {
    control: `${id}-control`,
    description: `${id}-description`,
    title: `${id}-title`,
  };
};

/** Where an action sits decides how loud it is. */
type ActionPlacement = "section" | "row" | "empty";

const quietVariant = (placement: ActionPlacement) =>
  placement === "section" || placement === "empty" ? "ghost" : "outline";

const ActionControl = ({
  action,
  disabledReason,
  pending = false,
  placement,
}: {
  action: RowAction;
  /** Why the action cannot act now; set, the action is disabled. */
  disabledReason?: string | undefined;
  /** Its row's work is in flight: no kind of action can start it again. */
  pending?: boolean | undefined;
  placement: ActionPlacement;
}) => {
  const disabled = disabledReason !== undefined;
  switch (action.kind) {
    case "destructive-dialog":
      return (
        <Button
          disabled={disabled}
          disabledReason={disabledReason}
          loading={pending}
          onClick={action.onOpen}
          size="sm"
          variant="destructive-outline"
        >
          {action.label}
        </Button>
      );
    case "link": {
      const Icon = action.icon;
      return (
        <Button
          disabled={disabled}
          disabledReason={disabledReason}
          loading={pending}
          render={
            <a
              href={disabled || pending ? undefined : action.href}
              onClick={disabled || pending ? undefined : action.onClick}
              download={action.download}
              target={action.external ? "_blank" : undefined}
              rel={action.external ? "noopener noreferrer" : undefined}
            />
          }
          size="sm"
          variant={quietVariant(placement)}
        >
          {Icon !== undefined && <Icon />}
          {action.label}
        </Button>
      );
    }
    case "button": {
      const Icon = action.icon;
      return (
        <Button
          disabled={disabled || pending}
          disabledReason={disabledReason}
          loading={action.pending ?? pending}
          aria-label={action.ariaLabel}
          aria-expanded={action.expanded}
          onClick={action.onPress}
          size="sm"
          variant={
            action.primary === true ? "default" : quietVariant(placement)
          }
        >
          {Icon !== undefined && <Icon />}
          {action.label}
        </Button>
      );
    }
    case "menu": {
      const [only, ...rest] = action.items;
      if (only !== undefined && rest.length === 0) {
        return (
          <Button
            aria-label={only.ariaLabel}
            disabled={disabled || pending}
            disabledReason={disabledReason}
            loading={pending}
            onClick={only.onSelect}
            size="sm"
            variant={quietVariant(placement)}
          >
            {only.label}
          </Button>
        );
      }
      const Icon = action.icon;
      return (
        <Menu>
          <MenuTrigger
            aria-label={action.ariaLabel}
            disabled={disabled || pending}
            render={
              <Button
                loading={pending}
                size="sm"
                variant={quietVariant(placement)}
              />
            }
          >
            {Icon !== undefined && <Icon />}
            {action.label}
            <ChevronDownIcon className="opacity-72" />
          </MenuTrigger>
          <MenuPopup align="end">
            {action.items.map((item) => (
              <MenuItem
                disabled={disabled || pending}
                key={item.label}
                onClick={item.onSelect}
              >
                {item.label}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      );
    }
    case "destructive":
      return (
        <DestructiveAction
          action={action}
          disabledReason={disabledReason}
          pending={pending}
        />
      );
    default:
      action satisfies never;
      return panic("Unknown row action");
  }
};

const DestructiveAction = ({
  action,
  disabledReason,
  pending,
}: {
  action: Extract<RowAction, { kind: "destructive" }>;
  disabledReason: string | undefined;
  pending: boolean;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        disabled={disabledReason !== undefined}
        disabledReason={disabledReason}
        loading={pending}
        onClick={() => setOpen(true)}
        size="sm"
        variant="destructive-outline"
      >
        {action.label}
      </Button>
      {/* A row that turns inactive while its dialog is open cannot be
          confirmed again until it can act. */}
      <DestructiveConfirmDialog
        cancelLabel={action.confirm.cancelLabel}
        confirmLabel={action.confirm.confirmLabel}
        confirmation={action.confirm.confirmation}
        describeFailure={action.confirm.describeFailure}
        description={action.confirm.description}
        inputLabel={action.confirm.inputLabel}
        loading={pending}
        onConfirm={async () =>
          disabledReason === undefined && !pending
            ? await action.onConfirm()
            : "keep-open"
        }
        onOpenChange={setOpen}
        open={open}
        phrase="in-label"
        title={action.confirm.title}
      />
    </>
  );
};

const RowItem = ({
  children,
  slot,
  media,
  state,
}: {
  children: React.ReactNode;
  slot: string;
  media?: RowMedia | undefined;
  state: RowState;
}) => (
  <li
    className="flex min-w-0 flex-col"
    data-media={media ? "" : undefined}
    data-row=""
    data-slot={slot}
    data-state={state.type}
  >
    {children}
  </li>
);

// A menu under its label in a narrow window takes the row's whole width, as a
// text field does (`RowsPanel`).
const Trailing = ({ children }: { children: React.ReactNode }) => (
  <span className="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2 max-sm:has-data-[slot=select-trigger]:w-full">
    {children}
  </span>
);

/* ── Rows ────────────────────────────────────────────────────────────────── */

const TextFieldRow = ({
  controlId,
  title,
  description,
  value,
  maxLength,
  dir,
  placeholder,
  requiredMessage,
  state,
  onSave,
}: TextFieldRowProps) => {
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const pending = state.type === "pending";
  const shown =
    draft ??
    (state.type === "pending" || state.type === "error" ? state.value : value);
  const failure =
    state.type === "error" && draft === undefined ? state.message : undefined;
  const error = invalid ? requiredMessage : failure;
  const status =
    state.type === "pending" || (state.type === "saved" && draft === undefined)
      ? state.label
      : undefined;
  const save = () => {
    if (pending || (draft === undefined && state.type !== "error")) {
      return;
    }
    const next = shown.trim();
    if (requiredMessage && !next) {
      setInvalid(true);
      return;
    }
    setDraft(undefined);
    if (next !== value) {
      onSave(next);
    }
  };
  return (
    <RowsPanel field={{ controlId, title, description, status, error }}>
      <Input
        id={controlId}
        dir={dir}
        maxLength={maxLength}
        placeholder={placeholder}
        aria-describedby={`${controlId}-description`}
        aria-invalid={!!error}
        aria-errormessage={error ? `${controlId}-error` : undefined}
        value={shown}
        disabled={pending}
        onChange={(event) => {
          if (state.type === "error") {
            state.onEdit();
          }
          setDraft(event.target.value);
          setInvalid(false);
        }}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
    </RowsPanel>
  );
};

/** One switch. Its text is the switch's label. */
const ToggleRow = ({
  checked,
  description,
  help,
  onChange,
  state = READY,
  title,
}: ToggleRowProps) => {
  const ids = useRowIds();
  return (
    <RowItem slot="toggle-row" state={state}>
      <div className={ROW_BOX_CLASS}>
        <RowText
          controlId={ids.control}
          description={description}
          descriptionId={ids.description}
          help={help}
          state={state}
          title={title}
          titleId={ids.title}
        />
        <Trailing>
          <Switch
            aria-describedby={
              description === undefined ? undefined : ids.description
            }
            aria-labelledby={ids.title}
            checked={checked}
            disabled={state.type === "disabled" || state.type === "pending"}
            disabledReason={rowDisabledReason(state)}
            id={ids.control}
            onCheckedChange={onChange}
          />
        </Trailing>
        <StateLine state={state} />
      </div>
    </RowItem>
  );
};

/** One choice: a select with its chevron, or 2 to 3 segments. */
const SelectRow = <Value extends string>({
  controlId,
  description,
  help,
  media,
  onChange,
  options,
  presentation,
  state = READY,
  title,
  value,
}: SelectRowProps<Value>) => {
  const ids = useRowIds();
  const inactive = state.type === "disabled" || state.type === "pending";
  return (
    <RowItem media={media} slot="select-row" state={state}>
      <div className={ROW_BOX_CLASS}>
        {media !== undefined && <LeadingMedia media={media} />}
        <RowText
          description={description}
          descriptionId={ids.description}
          help={help}
          state={state}
          title={title}
          titleId={ids.title}
        />
        <Trailing>
          {presentation === "menu" ? (
            <Select
              disabled={inactive}
              onValueChange={(next) => {
                if (next !== null) {
                  onChange(next);
                }
              }}
              value={value}
            >
              <SelectTrigger
                id={controlId ?? ids.control}
                aria-describedby={
                  description === undefined ? undefined : ids.description
                }
                aria-labelledby={ids.title}
                className="w-64 max-sm:w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {options.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <ToggleGroup<Value>
              aria-labelledby={ids.title}
              disabled={inactive}
              onValueChange={(next) => {
                const chosen = next[0];
                if (chosen !== undefined) {
                  onChange(chosen);
                }
              }}
              size="sm"
              value={[value]}
            >
              {options.map((option) => (
                <ToggleGroupItem<Value> key={option.value} value={option.value}>
                  {option.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          )}
        </Trailing>
        <StateLine state={state} />
      </div>
    </RowItem>
  );
};

/** One thing to do, at the row's end. */
const ActionRow = ({
  action,
  description,
  help,
  state = READY,
  title,
}: ActionRowProps) => {
  const ids = useRowIds();
  return (
    <RowItem slot="action-row" state={state}>
      <div className={ROW_BOX_CLASS}>
        <RowText
          description={description}
          descriptionId={ids.description}
          help={help}
          state={state}
          title={title}
          titleId={ids.title}
        />
        <Trailing>
          <ActionControl
            action={action}
            pending={state.type === "pending"}
            disabledReason={rowDisabledReason(state)}
            placement="row"
          />
        </Trailing>
        <StateLine state={state} />
      </div>
    </RowItem>
  );
};

/** A row that opens more: its value, then a chevron. The row is the control:
 *  a button, or the app's link for one that leads to an address. */
const LinkRow = ({
  description,
  link,
  onOpen,
  state = READY,
  title,
  value,
}: LinkRowProps) => {
  const ids = useRowIds();
  const control = useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        "aria-describedby":
          description === undefined ? undefined : ids.description,
        children: (
          <LinkRowFrame value={value}>
            <RowText
              description={description}
              descriptionId={ids.description}
              state={state}
              title={title}
              titleId={ids.title}
            />
          </LinkRowFrame>
        ),
        className: cn(
          ROW_BOX_CLASS,
          "hover:bg-muted-subtle focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:hover:bg-transparent",
        ),
      },
      link === undefined
        ? {
            disabled: state.type === "disabled" || state.type === "pending",
            onClick: onOpen,
            type: "button",
          }
        : {},
    ),
    render: link,
  });
  return (
    <RowItem slot="link-row" state={state}>
      {control}
      {(state.type === "error" || state.type === "disabled") && (
        <div className="px-(--rows-inset-x) pb-(--rows-inset-y)">
          <StateLine state={state} />
        </div>
      )}
    </RowItem>
  );
};

/** A named thing in an inventory: media, what it is, what it is doing. */
const ItemRow = ({
  link,
  actions,
  badge,
  description,
  help,
  media,
  selection,
  state = READY,
  status,
  title,
  value,
}: ItemRowProps) => {
  const ids = useRowIds();
  // A disabled item is still there and its status still true: only its
  // actions stop, so its text keeps full strength and the reason takes the
  // free line under the title.
  const reasonAsDescription =
    state.type === "disabled" && description === undefined;
  return (
    <RowItem media={media} slot="item-row" state={state}>
      <div
        className={cn(
          ROW_BOX_CLASS,
          link !== undefined &&
            selection === undefined &&
            actions === undefined &&
            help === undefined &&
            "relative",
        )}
      >
        {selection !== undefined && (
          <Checkbox
            aria-label={selection.label}
            checked={selection.checked}
            className="shrink-0"
            disabled={state.type === "pending" || state.type === "disabled"}
            onCheckedChange={(checked) => selection.onChange(checked)}
          />
        )}
        {media !== undefined && <LeadingMedia media={media} />}
        <RowText
          link={
            state.type === "pending" || state.type === "disabled"
              ? undefined
              : link
          }
          wholeLink={
            selection === undefined &&
            actions === undefined &&
            help === undefined
          }
          badge={badge}
          description={reasonAsDescription ? state.reason : description}
          descriptionId={ids.description}
          help={help}
          state={READY}
          title={title}
          titleId={ids.title}
        />
        {(status !== undefined ||
          value !== undefined ||
          actions !== undefined) && (
          <Trailing>
            {value !== undefined && (
              <span
                className="text-foreground text-sm tabular-nums"
                data-slot="rows-value"
              >
                {value}
              </span>
            )}
            {status !== undefined && <Status status={status} />}
            {actions?.map((action) => (
              <ActionControl
                action={action}
                pending={state.type === "pending"}
                disabledReason={rowDisabledReason(state)}
                key={action.id ?? action.label}
                placement="row"
              />
            ))}
          </Trailing>
        )}
        {!reasonAsDescription && <StateLine state={state} />}
      </div>
    </RowItem>
  );
};

/** A command and its keys; editing is offered the same way on every row. */
const ShortcutRow = ({
  description,
  editLabel,
  help,
  keys,
  onEdit,
  state = READY,
  title,
}: ShortcutRowProps) => {
  const ids = useRowIds();
  return (
    <RowItem slot="shortcut-row" state={state}>
      <div className={cn(ROW_BOX_CLASS, "group/shortcut")}>
        <RowText
          description={description}
          descriptionId={ids.description}
          help={help}
          state={state}
          title={title}
          titleId={ids.title}
        />
        <Trailing>
          {onEdit !== undefined && (
            <Button
              aria-label={editLabel ?? title}
              className="opacity-0 group-focus-within/shortcut:opacity-100 group-hover/shortcut:opacity-100 pointer-coarse:opacity-100"
              disabled={state.type === "disabled"}
              disabledReason={rowDisabledReason(state)}
              loading={state.type === "pending"}
              onClick={onEdit}
              size="icon-sm"
              variant="ghost"
            >
              <PencilIcon />
            </Button>
          )}
          <Kbd keys={keys} />
        </Trailing>
        <StateLine state={state} />
      </div>
    </RowItem>
  );
};

/* ── Grid ────────────────────────────────────────────────────────────────── */

type GridColumns = {
  columns: readonly RowsGridColumn[];
  /** The id of each column's label, in column order. */
  labelIds: readonly string[];
  /** The id of the line that says why a column cannot change. */
  reasonId: string;
};

const GridColumnsContext = createContext<GridColumns | null>(null);

// The text takes what the boxes leave, so a phone keeps the boxes beside it.
const GRID_LINE_CLASS =
  "grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-(--rows-inset-x)";

const GridCells = ({ children }: { children: React.ReactNode }) => (
  <span className="grid auto-cols-(--rows-grid-cell) grid-flow-col justify-items-center">
    {children}
  </span>
);

/** A section of rows that each turn on two or three things side by side. The
 *  column labels head the surface once; a disabled column says why there. */
const RowsGrid = ({
  children,
  columns,
  description,
  footnote,
  title,
}: RowsGridProps) => {
  const id = useId();
  const grid = useMemo(
    () => ({
      columns,
      labelIds: columns.map((_column, index) => `${id}-column-${index}`),
      reasonId: `${id}-disabled-reason`,
    }),
    [columns, id],
  );
  const { labelIds } = grid;
  const reasons = columns.flatMap((column) =>
    column.disabledReason === undefined ? [] : [column.disabledReason],
  );
  return (
    <RowsSection description={description} footnote={footnote} title={title}>
      <li className={cn(GRID_LINE_CLASS, "py-2")} data-slot="rows-grid-header">
        {/* Beside the labels, so the rows start at the same place with and
            without a reason. */}
        {reasons.length > 0 ? (
          <span
            className="text-muted-foreground text-xs leading-tight text-pretty"
            id={grid.reasonId}
          >
            {reasons.join(" ")}
          </span>
        ) : (
          <span aria-hidden="true" />
        )}
        <GridCells>
          {columns.map((column, index) => (
            <span
              className={cn(
                "text-muted-foreground text-center text-xs leading-tight font-medium text-balance wrap-break-word",
                column.disabledReason !== undefined && "opacity-64",
              )}
              id={labelIds[index]}
              key={column.label}
            >
              {column.label}
            </span>
          ))}
        </GridCells>
      </li>
      <GridColumnsContext value={grid}>{children}</GridColumnsContext>
    </RowsSection>
  );
};

const describedBy = (ids: readonly (string | null)[]) => {
  const present = ids.filter((id) => id !== null);
  return present.length === 0 ? undefined : present.join(" ");
};

/** One row of a grid section: its text, then one box per column. */
const GridRow = ({
  checked,
  description,
  onChange,
  state = READY,
  title,
}: GridRowProps) => {
  const ids = useRowIds();
  const grid = use(GridColumnsContext);
  if (grid === null) {
    return panic("A grid row belongs in a RowsGrid");
  }
  if (checked.length !== grid.columns.length) {
    return panic("A grid row has one value per column");
  }
  const rowInactive = state.type === "disabled" || state.type === "pending";
  return (
    <RowItem slot="grid-row" state={state}>
      <div
        className={cn(
          GRID_LINE_CLASS,
          "min-h-(--rows-min-height) gap-y-2 py-(--rows-inset-y)",
        )}
      >
        <RowText
          description={description}
          descriptionId={ids.description}
          state={state}
          title={title}
          titleId={ids.title}
        />
        <GridCells>
          {grid.columns.map((column, index) => (
            <Checkbox
              aria-describedby={describedBy([
                description === undefined ? null : ids.description,
                // A column that cannot change says why, once, beside the
                // headers; each of its boxes points there.
                column.disabledReason === undefined ? null : grid.reasonId,
              ])}
              aria-labelledby={`${ids.title} ${grid.labelIds[index] ?? ""}`}
              checked={checked[index] ?? false}
              disabled={rowInactive || column.disabledReason !== undefined}
              key={column.label}
              onCheckedChange={(next) => onChange(index, next)}
            />
          ))}
        </GridCells>
        <span className="col-span-2 empty:hidden">
          <StateLine state={state} />
        </span>
      </div>
    </RowItem>
  );
};

/** An empty section's one line, phrased as what fills it. */
const RowsEmpty = ({ action, message, link }: RowsEmptyProps) => (
  <li
    className={cn(ROW_BOX_CLASS, "text-muted-foreground text-sm")}
    data-slot="rows-empty"
  >
    <span className="min-w-0 flex-1 text-pretty">
      {link === undefined ? (
        message
      ) : (
        <a className="hover:underline" href={link.href} onClick={link.onClick}>
          {message}
        </a>
      )}
    </span>
    {action !== undefined && (
      <ActionControl action={action} placement="empty" />
    )}
  </li>
);

export {
  ActionRow,
  GridRow,
  ItemRow,
  LinkRow,
  RowsEmpty,
  RowsGrid,
  RowsPanel,
  RowsSection,
  RowsSummary,
  SelectRow,
  ShortcutRow,
  TextFieldRow,
  ToggleRow,
};
export type {
  ActionRowProps,
  GridRowProps,
  ItemRowProps,
  LinkRowProps,
  RowAction,
  RowMedia,
  RowsEmptyProps,
  RowsGridColumn,
  RowsGridProps,
  RowsPanelProps,
  RowsSectionProps,
  RowState,
  RowStatus,
  RowStatusTone,
  RowsSummaryProps,
  SelectRowProps,
  ShortcutRowProps,
  TextFieldRowProps,
  ToggleRowProps,
} from "./contract";
