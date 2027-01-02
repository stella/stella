/*
 * The row language's contract: one props type per component, shared by the
 * DOM renderer (./index.tsx, web and desktop) and the React Native renderer
 * (./index.native.tsx, iOS and Android). Every slot is a typed descriptor or
 * a translated string, never an arbitrary node, so a caller chooses content
 * and never layout. `RowsPanel` is the one exception: a form laid out inside
 * a surface.
 */

import type * as React from "react";

import type { LucideIcon } from "../../icons";
import type {
  DescribeFailure,
  DestructiveConfirmOutcome,
} from "../destructive-confirm-dialog";

/* ── Descriptors ─────────────────────────────────────────────────────────── */

/** What a status reports. Green operational, amber needs attention, red
 *  failure, neutral intentionally inactive. */
type RowStatusTone = "ok" | "attention" | "failure" | "inactive";

type RowStatus = { tone: RowStatusTone; label: string };

/** A row's leading media: inventories only, never options. */
type RowMedia =
  | { type: "icon"; icon: LucideIcon }
  | { type: "mark"; icon: React.ComponentType<React.SVGProps<SVGSVGElement>> }
  | { type: "avatar"; name: string; imageUrl?: string | undefined }
  /** An authentic mark: an app's own icon, a service's logo. */
  | { type: "image"; src: string; alt: string };

/** Picks a row for an action on several at once: a labelled checkbox
 *  before its media. The label names the row ("Select Brief.docx"). */
type RowSelection = {
  checked: boolean;
  /** The row cannot be picked; its action says why. */
  disabled?: boolean | undefined;
  label: string;
  onChange: (checked: boolean) => void;
};

/** More about a row, opened on press (never on hover alone). */
type RowHelp = { label: string; title: string; content: string } & (
  | { type?: "text" }
  | {
      type: "image";
      src: string | undefined;
      onOpenChange: (open: boolean) => void;
    }
);

/** Confirmation a destructive action must carry. */
type RowConfirmation = {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  /** Says why a rejected action failed. */
  describeFailure: DescribeFailure;
  /** The word the person types to confirm. */
  confirmation: string;
  /** Holds `confirmation`: the dialog shows the word nowhere else. */
  inputLabel: string;
};

type RowLink = {
  href: string;
  onClick?: React.MouseEventHandler<HTMLAnchorElement> | undefined;
};

type RowMenuItem = {
  label: string;
  onSelect: () => void;
  /** Names the button a lone item becomes when its label repeats on every
   *  row ("Sign out"); it starts with the label. */
  ariaLabel?: string | undefined;
};

/** Every action in the language. Emphasis is chosen by where it sits, not by
 *  the caller, except the one `primary` a screen may have. */
type RowAction = {
  /** The action's identity when its label changes while shown ("Copy",
   *  then "Copied"), so the control under focus stays mounted. Defaults to
   *  the label. */
  id?: string | undefined;
} & (
  | (RowLink & {
      kind: "link";
      label: string;
      icon?: LucideIcon | undefined;
      external?: boolean | undefined;
      download?: boolean | undefined;
    })
  | {
      /** A dedicated confirmation flow, e.g. account deletion with verification. */
      kind: "destructive-dialog";
      label: string;
      onOpen: () => void;
    }
  | {
      kind: "button";
      ariaLabel?: string | undefined;
      /** Why it cannot act now, when its row or section still can. */
      disabledReason?: string | undefined;
      expanded?: boolean | undefined;
      label: string;
      onPress: () => void;
      /** The screen's single setup step ("Turn on"). */
      primary?: boolean | undefined;
      icon?: LucideIcon | undefined;
      pending?: boolean | undefined;
    }
  | {
      /** Several choices behind one button. A lone item is shown as that
       *  button itself: opening a list to find one choice is a wasted press. */
      kind: "menu";
      ariaLabel?: string | undefined;
      label: string;
      icon?: LucideIcon | undefined;
      items: readonly RowMenuItem[];
    }
  | {
      kind: "destructive";
      label: string;
      confirm: RowConfirmation;
      onConfirm: () => Promise<DestructiveConfirmOutcome>;
    }
);

/** A row's interaction state. A disabled row says why, an error says what to
 *  do next; both inline, never behind hover. */
type RowState =
  | { type: "ready" }
  | { type: "pending"; reason?: string | undefined }
  | { type: "disabled"; reason: string }
  | {
      type: "error";
      message: string;
      recovery?: { label: string; onRecover: () => void } | undefined;
    };

/* ── Components ──────────────────────────────────────────────────────────── */

type RowLabel = string | { type: "skeleton" };
type RowsSkeletonProps = {
  title?: RowLabel | undefined;
  description?: RowLabel | undefined;
  media?: boolean | undefined;
  /** `link`: a row that opens more; `value`: one that also says what it is
   *  set to. */
  control?: "toggle" | "select" | "button" | "link" | "value" | undefined;
};
type RowsSectionProps = {
  title?: RowLabel | undefined;
  description?: RowLabel | undefined;
  /** How many items the section lists, after the title, already formatted
   *  in the reader's locale. */
  count?: string | undefined;
  /** One quiet action on the header ("Sign out all others"). */
  action?: RowAction | undefined;
  /** One muted line under the surface. */
  footnote?: string | undefined;
  children: React.ReactNode;
};

type RowsSummaryItem = {
  tone: RowStatusTone;
  title: string;
  detail?: string | undefined;
  /** Section on the page that holds the details. */
  href?: string | undefined;
};

/** One status or three, never two: a single status is an ordinary row. */
type RowsSummaryProps = {
  label: string;
  items: readonly [RowsSummaryItem, RowsSummaryItem, RowsSummaryItem];
};

/** What every row shares. */
type RowBaseProps = {
  title: string;
  description?: string | undefined;
  help?: RowHelp | undefined;
  state?: RowState | undefined;
};

type TextFieldRowProps = {
  controlId: string;
  title: string;
  description: string;
  value: string;
  maxLength: number;
  dir: "ltr" | "auto";
  placeholder?: string | undefined;
  requiredMessage?: string | undefined;
  state:
    | { type: "ready" }
    | { type: "saved"; label: string }
    | { type: "pending"; label: string; value: string }
    | { type: "error"; message: string; value: string; onEdit: () => void };
  onSave: (value: string) => void;
};

type ToggleRowProps = RowBaseProps & {
  checked: boolean;
  onChange: (checked: boolean) => void;
};

type SelectOption<Value extends string> = { value: Value; label: string };

type SelectRowProps<Value extends string> = RowBaseProps & {
  controlId?: string | undefined;
  value: Value;
  options: readonly SelectOption<Value>[];
  onChange: (value: Value) => void;
  /** `menu`: a select (searchable over 8 options). `segmented`: 2 or 3
   *  options side by side, wrapping under the text when narrow. */
  presentation: "menu" | "segmented";
  /** An inventory item that carries a choice (an app's recording mode). */
  media?: RowMedia | undefined;
};

type ActionRowProps = RowBaseProps & { action: RowAction };

/** The whole row is the control, so it carries no help of its own. */
type LinkRowProps = Omit<RowBaseProps, "help" | "state"> & {
  /** The current value or count, before the chevron; a long one wraps. */
  value?: React.ReactNode;
} & (
    | {
        onOpen: () => void;
        link?: undefined;
        state?: RowState | undefined;
      }
    | {
        /** The app's own link element, for a row that is an address. */
        link: React.ReactElement;
        onOpen?: undefined;
        /** An address cannot be disabled; a row that must be opens nothing. */
        state?: Extract<RowState, { type: "ready" | "error" }> | undefined;
      }
  );

type ItemRowProps = RowBaseProps & {
  /** Offered when the section acts on several items at once. */
  selection?: RowSelection | undefined;
  link?: RowLink | undefined;
  media?: RowMedia | undefined;
  /** What the thing is ("This device"). Neutral, never a status. */
  badge?: string | undefined;
  /** What it is doing. */
  status?: RowStatus | undefined;
  /** A measure the item carries, before its actions: a duration, a size,
   *  already formatted in the reader's locale. */
  value?: string | undefined;
  /** At most two visible actions. */
  actions?: readonly [RowAction] | readonly [RowAction, RowAction] | undefined;
};

type ShortcutRowProps = RowBaseProps & {
  /** The keys, in `Kbd` notation (`["Mod", "K"]`). */
  keys: readonly [string, ...string[]];
  onEdit?: (() => void) | undefined;
  editLabel?: string | undefined;
};

/** One column of a grid section: what each row's box in it turns on. */
type RowsGridColumn = {
  label: string;
  /** Why the column cannot change now; set, every box in it is disabled. */
  disabledReason?: string | undefined;
};

/** A section whose rows each turn on two or three things side by side (a
 *  notification on each channel). The column labels show once, over the
 *  rows; a disabled column's label opens its reason. */
type RowsGridProps = {
  title?: string | undefined;
  description?: string | undefined;
  columns:
    | readonly [RowsGridColumn, RowsGridColumn]
    | readonly [RowsGridColumn, RowsGridColumn, RowsGridColumn];
  /** One muted line under the surface. */
  footnote?: string | undefined;
  children: React.ReactNode;
};

/** A grid section before its data: the labels it already knows. */
type RowsGridSkeletonProps = {
  columns: readonly { key: string; label: RowLabel }[];
  rows: readonly {
    key: string;
    title: RowLabel;
    description?: RowLabel | undefined;
  }[];
};

/** One row of a grid section: one box per column, in column order. */
type GridRowProps = Omit<RowBaseProps, "help"> & {
  checked: readonly boolean[];
  onChange: (column: number, checked: boolean) => void;
};

type RowsPanelProps = {
  children: React.ReactNode;
  field?: {
    controlId: string;
    title: RowLabel;
    description: RowLabel;
    status?: string | undefined;
    error?: string | undefined;
  };
};

type RowsEmptyProps = {
  message: string;
  link?: RowLink | undefined;
  action?: RowAction | undefined;
};

export type {
  ActionRowProps,
  GridRowProps,
  ItemRowProps,
  LinkRowProps,
  RowAction,
  RowBaseProps,
  RowConfirmation,
  RowHelp,
  RowLabel,
  RowMedia,
  RowMenuItem,
  RowSelection,
  RowsEmptyProps,
  RowsGridColumn,
  RowsGridProps,
  RowsGridSkeletonProps,
  RowsPanelProps,
  RowsSectionProps,
  RowsSkeletonProps,
  RowState,
  RowStatus,
  RowStatusTone,
  RowsSummaryItem,
  RowsSummaryProps,
  SelectOption,
  SelectRowProps,
  ShortcutRowProps,
  TextFieldRowProps,
  ToggleRowProps,
};
