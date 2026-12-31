"use client";

import {
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { panic } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import {
  CalendarIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "../icons";
import { FIELD_TRIGGER_CLASS_NAME } from "../lib/field-trigger";
import type { OverlayLayer } from "../lib/overlay-layer";
import { ANCHORED_POPUP_MOTION } from "../lib/overlay-motion";
import { cn } from "../lib/utils";
import { getLocaleWeekInfo, getWeekendDays } from "../lib/week";
import { Button, buttonVariants } from "./button";
import { DateField, dateInputProblem } from "./date-field";
import { dateReader, type YearlessDate } from "./date-field.logic";
import {
  type CalendarMonth,
  DATE_PICKER_MODE,
  type DatePickerMode,
  DEFAULT_PICKER_TIME,
  formatDateTimeValue,
  joinPickerTime,
  localDateFromTimestamp,
  millisecondsUntilNextLocalDate,
  parseDateTimeValue,
  type PickerClock,
  resolveCalendarOpeningDate,
  resolveCalendarViewMonth,
  shiftCalendarDate,
} from "./date-picker-popover.logic";
import { DirectionalIcon } from "./directional-icon";
import { Input } from "./input";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";
import { TimeField } from "./time-field";
import { TruncatedText } from "./truncated-text";

// ---------------------------------------------------------------------------
// Calendar utilities
// ---------------------------------------------------------------------------

type CalendarDay = {
  date: string;
  isCurrentMonth: boolean;
  isToday: boolean;
  isWeekend: boolean;
};

type CalendarWeekday = {
  isWeekend: boolean;
  label: string;
};

const toISODate = (date: Temporal.PlainDate): string => date.toString();
const toUTCDateTime = (date: Temporal.PlainDate): number =>
  date.toZonedDateTime({
    plainTime: Temporal.PlainTime.from("00:00"),
    timeZone: "UTC",
  }).epochMilliseconds;
const HYDRATION_DATE = "1970-01-01";
const HYDRATION_LOCALE = "en";
const noopSubscribe = (_onStoreChange: () => void) => () => undefined;

const getLocalToday = (): string =>
  localDateFromTimestamp(Temporal.Now.instant().epochMilliseconds);

const localDateListeners = new Set<() => void>();
let localDateTimeoutId: ReturnType<typeof setTimeout> | undefined;

const notifyLocalDateListeners = () => {
  for (const listener of localDateListeners) {
    listener();
  }
};

const scheduleNextLocalDate = () => {
  if (localDateTimeoutId !== undefined) {
    clearTimeout(localDateTimeoutId);
  }
  localDateTimeoutId = setTimeout(() => {
    notifyLocalDateListeners();
    if (localDateListeners.size > 0) {
      scheduleNextLocalDate();
    }
  }, millisecondsUntilNextLocalDate(Temporal.Now.instant().epochMilliseconds));
};

const refreshLocalDateEnvironment = () => {
  notifyLocalDateListeners();
  if (localDateListeners.size > 0) {
    scheduleNextLocalDate();
  }
};

const startLocalDateSubscription = () => {
  scheduleNextLocalDate();
  globalThis.addEventListener("focus", refreshLocalDateEnvironment);
};

const stopLocalDateSubscription = () => {
  globalThis.removeEventListener("focus", refreshLocalDateEnvironment);
  if (localDateTimeoutId !== undefined) {
    clearTimeout(localDateTimeoutId);
    localDateTimeoutId = undefined;
  }
};

const subscribeToLocalDate = (onStoreChange: () => void) => {
  localDateListeners.add(onStoreChange);
  if (localDateListeners.size === 1) {
    startLocalDateSubscription();
  }
  return () => {
    localDateListeners.delete(onStoreChange);
    if (localDateListeners.size === 0) {
      stopLocalDateSubscription();
    }
  };
};

const useHydrationSafeToday = (getToday: () => string): string =>
  useSyncExternalStore(subscribeToLocalDate, getToday, () => HYDRATION_DATE);

const useHydrationSafeBrowserLocale = (): string =>
  useSyncExternalStore(
    noopSubscribe,
    () => navigator.language || HYDRATION_LOCALE,
    () => HYDRATION_LOCALE,
  );

const getFirstDayOfWeek = (locale: string): number => {
  const info = getLocaleWeekInfo(locale);
  if (!info) {
    return 0;
  }
  // Convert Intl's 1=Mon … 7=Sun firstDay to the picker's 0=Mon … 6=Sun index.
  return info.firstDay === 7 ? 6 : info.firstDay - 1;
};

type GetMonthDaysOptions = {
  year: number;
  month: number;
  firstDow: number;
  weekendDays: ReadonlySet<number>;
  today: string;
};

const getMonthDays = ({
  year,
  month,
  firstDow,
  weekendDays,
  today,
}: GetMonthDaysOptions): CalendarDay[] => {
  const days: CalendarDay[] = [];
  const first = Temporal.PlainDate.from({ year, month: month + 1, day: 1 });
  const startOffset = (first.dayOfWeek - 1 - firstDow + 7) % 7;
  const start = first.subtract({ days: startOffset });

  for (let i = 0; i < 42; i++) {
    const d = start.add({ days: i });
    const iso = toISODate(d);
    days.push({
      date: iso,
      isCurrentMonth: d.month === month + 1,
      isToday: iso === today,
      isWeekend: weekendDays.has(d.dayOfWeek % 7),
    });
  }
  return days;
};

const weekdayFormatters = new Map<string, Intl.DateTimeFormat>();

const getWeekdayFormatter = (locale: string): Intl.DateTimeFormat => {
  const fmt =
    weekdayFormatters.get(locale) ??
    new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  weekdayFormatters.set(locale, fmt);
  return fmt;
};

const getWeekdayLabels = (
  locale: string,
  firstDow: number,
  weekendDays: ReadonlySet<number>,
): CalendarWeekday[] => {
  const fmt = getWeekdayFormatter(locale);
  return Array.from({ length: 7 }, (_, i) => {
    const d = Temporal.PlainDate.from("2024-01-01").add({
      days: (i + firstDow) % 7,
    });
    return {
      isWeekend: weekendDays.has(d.dayOfWeek % 7),
      label: fmt.format(toUTCDateTime(d)),
    };
  });
};

const monthFormatters = new Map<string, Intl.DateTimeFormat>();

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

const getDateFormatter = (
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = `${locale}:${JSON.stringify(options)}`;
  const formatter =
    dateFormatters.get(key) ?? new Intl.DateTimeFormat(locale, options);
  dateFormatters.set(key, formatter);
  return formatter;
};

const getMonthFormatter = (
  locale: string,
  format: "long" | "short",
): Intl.DateTimeFormat => {
  const key = `${locale}:${format}`;
  const fmt =
    monthFormatters.get(key) ??
    new Intl.DateTimeFormat(locale, {
      month: format,
      // The picker grid is Gregorian; pin labels so a Hijri locale preference
      // does not mislabel Gregorian months (numerals still follow the locale).
      calendar: "gregory",
      timeZone: "UTC",
    });
  monthFormatters.set(key, fmt);
  return fmt;
};

const getMonthLabels = (
  locale: string,
  format: "long" | "short" = "long",
): string[] => {
  const fmt = getMonthFormatter(locale, format);
  return Array.from({ length: 12 }, (_, i) =>
    fmt.format(
      toUTCDateTime(
        Temporal.PlainDate.from({ year: 2024, month: i + 1, day: 1 }),
      ),
    ),
  );
};

const monthYearFormatters = new Map<string, Intl.DateTimeFormat>();

const getMonthYearFormatter = (locale: string): Intl.DateTimeFormat => {
  const fmt =
    monthYearFormatters.get(locale) ??
    new Intl.DateTimeFormat(locale, {
      month: "long",
      year: "numeric",
      calendar: "gregory",
      timeZone: "UTC",
    });
  monthYearFormatters.set(locale, fmt);
  return fmt;
};

const formatMonthYear = (locale: string, year: number, month: number): string =>
  getMonthYearFormatter(locale).format(
    toUTCDateTime(Temporal.PlainDate.from({ year, month: month + 1, day: 1 })),
  );

const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();

const getRelativeTimeFormatter = (locale: string): Intl.RelativeTimeFormat => {
  const fmt =
    relativeTimeFormatters.get(locale) ??
    new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  relativeTimeFormatters.set(locale, fmt);
  return fmt;
};

/** Derive a locale-correct "Today" label (e.g., "Dnes", "Heute", "Today"). */
const deriveTodayLabel = (locale: string): string => {
  const raw = getRelativeTimeFormatter(locale).format(0, "day");
  return raw.charAt(0).toUpperCase() + raw.slice(1);
};

const utcDateTimeFromDate = (date: Date): string =>
  Temporal.Instant.fromEpochMilliseconds(date.getTime())
    .toZonedDateTimeISO("UTC")
    .toPlainDateTime()
    .toString({ smallestUnit: "minute" });

const normalizeDate = (v: string | Date | null | undefined): string => {
  if (v === null || v === undefined) {
    return "";
  }
  if (v instanceof Date) {
    return Temporal.Instant.fromEpochMilliseconds(v.getTime())
      .toZonedDateTimeISO("UTC")
      .toPlainDate()
      .toString();
  }
  return v.length >= 10 ? v.slice(0, 10) : v;
};

const addDays = (iso: string, n: number): string =>
  Temporal.PlainDate.from(iso).add({ days: n }).toString();

const isBefore = (a: string, b: string): boolean => a < b;
const isAfter = (a: string, b: string): boolean => a > b;

/** Round down to the start of a decade (e.g. 2026 → 2020). */
const decadeStart = (year: number): number => Math.floor(year / 10) * 10;

const DECADE_SIZE = 12; // 10 years + 1 before + 1 after for context

// ---------------------------------------------------------------------------
// Sub-views
// ---------------------------------------------------------------------------

type PickerView = "days" | "months" | "years";

const DISPLAY_DATE_FORMAT = {
  month: "short",
  day: "numeric",
  year: "numeric",
  calendar: "gregory",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;

const DISPLAY_DATE_TIME_FORMAT = {
  ...DISPLAY_DATE_FORMAT,
  hour: "numeric",
  minute: "2-digit",
} as const satisfies Intl.DateTimeFormatOptions;

/** What the picker holds, per mode. `date` is `""` while nothing is set. */
type PickerSelection =
  | { mode: typeof DATE_PICKER_MODE.date; date: string }
  | {
      mode: typeof DATE_PICKER_MODE.dateTime;
      date: string;
      time: string | null;
    };

const resolveSelection = (
  mode: DatePickerMode,
  value: string | Date | null,
): PickerSelection => {
  switch (mode) {
    case DATE_PICKER_MODE.date: {
      return { mode, date: normalizeDate(value) };
    }
    case DATE_PICKER_MODE.dateTime: {
      const parsed = parseDateTimeValue(
        value instanceof Date ? utcDateTimeFromDate(value) : value,
      );
      return {
        mode: DATE_PICKER_MODE.dateTime,
        date: parsed?.date ?? "",
        time: parsed?.time ?? null,
      };
    }
    default: {
      mode satisfies never;
      return panic(`Unhandled date picker mode: ${String(mode)}`);
    }
  }
};

/** Locale-formatted trigger text, or null while nothing is set. */
const formatSelection = (
  locale: string,
  selection: PickerSelection,
): string | null => {
  if (selection.date === "") {
    return null;
  }
  const date = Temporal.PlainDate.from(selection.date);
  switch (selection.mode) {
    case DATE_PICKER_MODE.date: {
      return getDateFormatter(locale, DISPLAY_DATE_FORMAT).format(
        toUTCDateTime(date),
      );
    }
    case DATE_PICKER_MODE.dateTime: {
      const instant = date.toZonedDateTime({
        plainTime: Temporal.PlainTime.from(
          selection.time ?? DEFAULT_PICKER_TIME,
        ),
        timeZone: "UTC",
      }).epochMilliseconds;
      return getDateFormatter(locale, DISPLAY_DATE_TIME_FORMAT).format(instant);
    }
    default: {
      selection satisfies never;
      return panic(`Unhandled date picker mode: ${String(selection)}`);
    }
  }
};

const TRIGGER_VARIANT_CLASS_NAMES = {
  inline: cn(
    "flex h-auto min-h-7 w-full min-w-0 items-center gap-1.5",
    "rounded-md px-1.5 text-sm",
    "hover:bg-muted",
    "data-disabled:pointer-events-none data-disabled:opacity-64",
  ),
  field: cn(FIELD_TRIGGER_CLASS_NAME, "min-w-0 justify-start gap-1.5"),
  toolbar: buttonVariants({ size: "sm", variant: "ghost" }),
} as const satisfies Record<DatePickerPopoverVariant, string>;

type NavigationLabels = { next: string; previous: string };

type PopupLabels = {
  dialog: string;
  navigation: Record<PickerView, NavigationLabels>;
  time: string;
};

/** The package carries no catalogs: English defaults the host replaces. */
const resolvePopupLabels = (props: DatePickerPopoverProps): PopupLabels => ({
  dialog: props.dialogLabel ?? "Date picker",
  navigation: {
    days: {
      next: props.nextMonthLabel ?? "Next month",
      previous: props.previousMonthLabel ?? "Previous month",
    },
    months: {
      next: props.nextYearLabel ?? "Next year",
      previous: props.previousYearLabel ?? "Previous year",
    },
    years: {
      next: props.nextDecadeLabel ?? "Next decade",
      previous: props.previousDecadeLabel ?? "Previous decade",
    },
  },
  time: props.timeLabel ?? "Time",
});

type PickerSizeClassNames = {
  popup: string;
  heading: string;
  day: string;
  /** Month and year cells. */
  cell: string;
};

const PICKER_SIZE_CLASS_NAMES = {
  compact: { popup: "w-60", heading: "", day: "", cell: "" },
  touch: {
    // Seven 44px day columns.
    popup: "w-60 pointer-coarse:w-77",
    heading: "pointer-coarse:min-h-11 pointer-coarse:text-sm",
    day: "pointer-coarse:size-11 pointer-coarse:text-sm",
    cell: "pointer-coarse:min-h-11 pointer-coarse:text-sm",
  },
} as const satisfies Record<DatePickerPopoverSize, PickerSizeClassNames>;

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

/**
 * `compact` keeps the dense 32px day cells everywhere. `touch` grows day,
 * month, and year cells to 44px targets under a coarse pointer and leaves a
 * fine pointer on the compact metric.
 */
type DatePickerPopoverSize = "compact" | "touch";

/**
 * `inline` is the borderless trigger for property rows and table cells;
 * `field` is the bordered box form controls share with `SelectTrigger`;
 * `toolbar` uses the compact button metric for standalone actions.
 */
type DatePickerPopoverVariant = "inline" | "field" | "toolbar";

type DatePickerPopoverProps = {
  /**
   * `date` (default) reads and writes `YYYY-MM-DD`. `date-time` reads and
   * writes `YYYY-MM-DDTHH:mm`, a zone-less wall-clock time the host converts
   * to and from an instant in the time zone it owns. A `Date` is read in UTC
   * in both modes, so a string is the way to keep a local wall-clock time.
   */
  mode?: DatePickerMode;
  value: string | Date | null;
  onChange: (value: string | null) => void;
  id?: string;
  /** ID of the visible field label, when the picker is part of a form field. */
  labelledBy?: string;
  /** Merged into the trigger's classes. */
  className?: string;
  disabled?: boolean;
  /** Hide the clear button, for fields that must keep a value. */
  hideClear?: boolean;
  size?: DatePickerPopoverSize;
  variant?: DatePickerPopoverVariant;
  locale?: string;
  isOverdue?: boolean;
  /** Highlight a date due today in the caller's calendar. */
  isToday?: boolean;
  showIcon?: boolean;
  showChevron?: boolean;
  /** Shown in the trigger when no date is set. Falls back to an em dash so
   *  the control still has height; pass a call-to-action ("Select date…") to
   *  make the empty state self-explanatory. */
  placeholderLabel?: string;
  /** Replaces the formatted date in the trigger, as a week range does. */
  triggerLabel?: string;
  clearLabel?: string;
  defaultOpen?: boolean;
  open?: boolean;
  triggerRef?: React.Ref<HTMLButtonElement> | undefined;
  /** Keep the trigger focused when opening a following range bound. */
  focusTriggerOnOpen?: boolean;
  /** Enables direct date entry, with host-localized validation. */
  dateInputLabel?: string;
  /** Enables typing in a form field. Bordered range filters keep their button. */
  editable?: boolean;
  /** Text an `editable` field opens with: typed before and never accepted. */
  draftText?: string | undefined;
  /** Hears the text of an `editable` field while it is no accepted date, and
   *  null once it is one, was given up or was replaced from the calendar. */
  onDraftTextChange?: (text: string | null) => void;
  /** How to read a month and day typed without a year. Defaults to the
   * nearest occurrence. A range end can instead follow its ISO start day. */
  yearlessDate?: YearlessDate;
  fieldLabels?: {
    language: string;
    hint: string;
    invalid: string;
    monthLimit: (parts: {
      month: string;
      days: string;
      year: string;
    }) => string;
  };

  outOfRangeLabel?: string;
  noFuture?: boolean;
  /** Host-owned calendar date; defaults to the browser timezone. */
  getToday?: () => string;
  onOpenChange?: (open: boolean) => void;
  /** Label for the "go to today" button. Auto-localized from the locale when omitted. */
  todayLabel?: string;
  overdueLabel?: string;
  /** Accessible name of the popup. The package carries no catalogs, so the
   *  English defaults below are meant to be replaced by the host. */
  dialogLabel?: string;
  previousMonthLabel?: string;
  nextMonthLabel?: string;
  previousYearLabel?: string;
  nextYearLabel?: string;
  previousDecadeLabel?: string;
  nextDecadeLabel?: string;
  /** Label of the time input in `date-time` mode. */
  timeLabel?: string;
  /** Inclusive `YYYY-MM-DD` bounds; in `date-time` mode they bound the day. */
  minDate?: string | undefined;
  maxDate?: string | undefined;
  isDateDisabled?: (date: string) => boolean;
  layer?: OverlayLayer;
};

/** The trigger keeps its height with an em dash when nothing has a label. */
const firstLabel = (...labels: readonly (string | null | undefined)[]) =>
  labels.find((label) => label !== null && label !== undefined) ?? "—";

type DatePickerPopoverContentProps = DatePickerPopoverProps & {
  fieldInput?: React.RefObject<HTMLInputElement | null>;
  locale: string;
  today: string;
};

const FieldCalendarButton = ({
  picker,
  displayLabel,
  dialog,
}: {
  picker: DatePickerPopoverProps;
  displayLabel: string;
  dialog: string;
}) => {
  const displayValueId = useId();
  const { labelledBy, dateInputLabel, placeholderLabel, triggerRef, disabled } =
    picker;
  return (
    <PopoverTrigger
      disabled={disabled}
      render={
        <Button
          aria-labelledby={
            labelledBy ? `${labelledBy} ${displayValueId}` : undefined
          }
          aria-label={
            labelledBy
              ? undefined
              : (dateInputLabel ?? placeholderLabel ?? dialog)
          }
          ref={triggerRef}
          size="icon-xs"
          type="button"
          variant="ghost"
        />
      }
    >
      <CalendarIcon />
      <span className="sr-only" id={displayValueId}>
        {dialog} {displayLabel}
      </span>
    </PopoverTrigger>
  );
};

const fieldFocus = (input: DatePickerPopoverContentProps["fieldInput"]) =>
  input ? { align: "end" as const, finalFocus: input } : {};

const dateTriggerTone = (
  hasDate: boolean,
  overdue: boolean,
  today?: boolean,
) => {
  if (overdue) {
    return "text-destructive";
  }
  if (!hasDate) {
    return "text-muted-foreground";
  }
  return today ? "text-warning" : "text-foreground";
};

const DateTriggerEnd = ({ picker }: { picker: DatePickerPopoverProps }) => (
  <>
    {picker.isOverdue && picker.overdueLabel && (
      <span className="text-destructive text-xs">{picker.overdueLabel}</span>
    )}
    {picker.showChevron && <ChevronDownIcon className="size-3.5 shrink-0" />}
  </>
);

const DatePickerPopoverContent = (props: DatePickerPopoverContentProps) => {
  const {
    id,
    labelledBy,
    className,
    disabled,
    hideClear,
    size = "compact",
    variant = "inline",
    mode = DATE_PICKER_MODE.date,
    value: rawValue,
    onChange,
    locale,
    isOverdue = false,
    showIcon = true,
    placeholderLabel,
    triggerLabel,
    clearLabel = "Clear date",
    defaultOpen = false,
    open: controlledOpen,
    triggerRef,
    focusTriggerOnOpen = false,
    dateInputLabel,
    onOpenChange,
    todayLabel: todayLabelProp,
    minDate,
    maxDate,
    isDateDisabled,
    layer = "default",
    today,
  } = props;
  const selection = resolveSelection(mode, rawValue);
  const value = selection.date;
  const labels = resolvePopupLabels(props);
  const sizeClassNames = PICKER_SIZE_CLASS_NAMES[size];
  const displayValueId = useId();
  const todayLabel = todayLabelProp ?? deriveTodayLabel(locale);
  const firstDow = useMemo(() => getFirstDayOfWeek(locale), [locale]);
  const weekendDays = useMemo(() => getWeekendDays(locale), [locale]);

  const [viewMonthOverride, setViewMonthOverride] =
    useState<CalendarMonth | null>(null);
  const openingDate = resolveCalendarOpeningDate({
    value,
    today,
    minDate,
    maxDate,
  });
  const { month: viewMonth, year: viewYear } = resolveCalendarViewMonth({
    override: viewMonthOverride,
    today,
    value: openingDate,
  });
  const [view, setView] = useState<PickerView>("days");
  const [decadeBaseOverride, setDecadeBaseOverride] = useState<number | null>(
    null,
  );
  const decadeBase = decadeBaseOverride ?? decadeStart(viewYear);

  const days = getMonthDays({
    year: viewYear,
    month: viewMonth,
    firstDow,
    weekendDays,
    today,
  });
  const weekdays = useMemo(
    () => getWeekdayLabels(locale, firstDow, weekendDays),
    [locale, firstDow, weekendDays],
  );

  const [focusedDate, setFocusedDate] = useState("");
  const gridRef = useRef<HTMLDivElement>(null);

  const isDayDisabled = useCallback(
    (date: string): boolean => {
      if (minDate && isBefore(date, minDate)) {
        return true;
      }
      if (maxDate && isAfter(date, maxDate)) {
        return true;
      }
      if (isDateDisabled?.(date)) {
        return true;
      }
      return false;
    },
    [minDate, maxDate, isDateDisabled],
  );

  // Alt+Down can open a form calendar directly from the input. Clear
  // navigation on both dismissal and selection so it starts on the typed day.
  const resetFieldNavigation = () => {
    setViewMonthOverride(null);
    setFocusedDate("");
  };
  const dateDraft = useDatePickerDraft({
    value,
    picker: props,
    onChange: (next) => {
      if (props.fieldInput) {
        resetFieldNavigation();
      }
      onChange(next);
    },
  });

  const displayLabel = firstLabel(
    triggerLabel,
    formatSelection(locale, selection),
    placeholderLabel,
  );

  const selectDay = (date: string) => {
    switch (selection.mode) {
      case DATE_PICKER_MODE.date: {
        dateDraft.apply(date);
        return;
      }
      case DATE_PICKER_MODE.dateTime: {
        dateDraft.apply(
          formatDateTimeValue({
            date,
            time: selection.time ?? DEFAULT_PICKER_TIME,
          }),
        );
        return;
      }
      default: {
        selection satisfies never;
        panic(`Unhandled date picker mode: ${String(selection)}`);
      }
    }
  };

  const handleTimeChange = (clock: PickerClock) => {
    if (value === "") {
      return;
    }
    dateDraft.apply(
      formatDateTimeValue({ date: value, time: joinPickerTime(clock) }),
    );
  };

  const formatDayLabel = useCallback(
    (iso: string): string =>
      getDateFormatter(locale, {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
        calendar: "gregory",
        timeZone: "UTC",
      }).format(toUTCDateTime(Temporal.PlainDate.from(iso))),
    [locale],
  );

  // Keyboard handler for the day grid
  const handleGridKeyDown = (e: React.KeyboardEvent) => {
    const firstDay = days.at(0);
    if (!firstDay) {
      return;
    }
    const current = focusedDate || openingDate || firstDay.date;
    let next: string | null = null;

    // The day grid lays out inline (right-to-left under RTL), so the
    // horizontal arrows must follow visual direction: ArrowLeft advances
    // a day when the grid flows right-to-left. Read the rendered grid's
    // computed direction so this stays correct regardless of how the host
    // app or an enclosing subtree sets `dir`. Up/Down are block-axis and
    // never mirror.
    const isRtl =
      gridRef.current !== null &&
      getComputedStyle(gridRef.current).direction === "rtl";
    const horizontalStep = isRtl ? -1 : 1;

    if (e.key === "ArrowRight") {
      next = addDays(current, horizontalStep);
    } else if (e.key === "ArrowLeft") {
      next = addDays(current, -horizontalStep);
    } else if (e.key === "ArrowDown") {
      next = addDays(current, 7);
    } else if (e.key === "ArrowUp") {
      next = addDays(current, -7);
    } else if (e.key === "Home") {
      const dow = Temporal.PlainDate.from(current).dayOfWeek - 1;
      const offset = (dow - firstDow + 7) % 7;
      next = addDays(current, -offset);
    } else if (e.key === "End") {
      const dow = Temporal.PlainDate.from(current).dayOfWeek - 1;
      const offset = (dow - firstDow + 7) % 7;
      next = addDays(current, 6 - offset);
    } else if (e.key === "PageUp") {
      next = shiftCalendarDate(
        current,
        e.shiftKey ? { years: -1 } : { months: -1 },
      );
    } else if (e.key === "PageDown") {
      next = shiftCalendarDate(
        current,
        e.shiftKey ? { years: 1 } : { months: 1 },
      );
    } else {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (!isDayDisabled(current)) {
          selectDay(current);
        }
      }
      return;
    }

    e.preventDefault();
    if (next) {
      setFocusedDate(next);
      const nextDate = Temporal.PlainDate.from(next);
      const nextMonth = nextDate.month - 1;
      const nextYear = nextDate.year;
      if (nextMonth !== viewMonth || nextYear !== viewYear) {
        setViewMonthOverride({ month: nextMonth, year: nextYear });
      }
      requestAnimationFrame(() => {
        const btn = gridRef.current?.querySelector<HTMLButtonElement>(
          `[data-date="${next}"]`,
        );
        btn?.focus();
      });
    }
  };

  // -- Navigation handlers per view --

  const handlePrev = () => {
    if (view === "days") {
      if (viewMonth === 0) {
        setViewMonthOverride({ month: 11, year: viewYear - 1 });
      } else {
        setViewMonthOverride({ month: viewMonth - 1, year: viewYear });
      }
    } else if (view === "months") {
      setViewMonthOverride({ month: viewMonth, year: viewYear - 1 });
    } else {
      setDecadeBaseOverride(decadeBase - 10);
    }
  };

  const handleNext = () => {
    if (view === "days") {
      if (viewMonth === 11) {
        setViewMonthOverride({ month: 0, year: viewYear + 1 });
      } else {
        setViewMonthOverride({ month: viewMonth + 1, year: viewYear });
      }
    } else if (view === "months") {
      setViewMonthOverride({ month: viewMonth, year: viewYear + 1 });
    } else {
      setDecadeBaseOverride(decadeBase + 10);
    }
  };

  // Header label per view
  const headerLabel = (() => {
    if (view === "days") {
      return formatMonthYear(locale, viewYear, viewMonth);
    }
    if (view === "months") {
      return String(viewYear);
    }
    return `${decadeBase}\u2013${decadeBase + 9}`;
  })();

  const handleHeaderClick = () => {
    if (view === "days") {
      setView("months");
    } else if (view === "months") {
      setDecadeBaseOverride(decadeStart(viewYear));
      setView("years");
    }
    // In years view, clicking header does nothing (top level)
  };

  const handleMonthSelect = (month: number) => {
    setViewMonthOverride({ month, year: viewYear });
    setView("days");
  };

  const handleYearSelect = (year: number) => {
    setViewMonthOverride({ month: viewMonth, year });
    setDecadeBaseOverride(decadeStart(year));
    setView("months");
  };

  // Current selection context for the sub-grids (null when no date selected)
  const selectedYear = value ? Temporal.PlainDate.from(value).year : null;
  const selectedMonth = value ? Temporal.PlainDate.from(value).month - 1 : null;

  // Reset view state when the popover closes so reopening always shows the day grid
  const handleOpenChange = (open: boolean) => {
    onOpenChange?.(open);
    if (open) {
      setViewMonthOverride(null);
      setFocusedDate(openingDate);
    }
    if (!open) {
      if (props.fieldInput) {
        resetFieldNavigation();
      }
      setView("days");
      setDecadeBaseOverride(decadeStart(viewYear));
    }
  };

  const triggerToneClassName = dateTriggerTone(
    Boolean(value),
    isOverdue,
    props.isToday,
  );

  return (
    <Popover
      defaultOpen={defaultOpen}
      open={controlledOpen}
      onOpenChange={handleOpenChange}
    >
      {props.fieldInput ? (
        <FieldCalendarButton
          picker={props}
          displayLabel={displayLabel}
          dialog={labels.dialog}
        />
      ) : (
        <PopoverTrigger
          disabled={disabled}
          render={
            <button
              aria-label={!labelledBy && value ? displayLabel : undefined}
              aria-labelledby={
                labelledBy ? `${labelledBy} ${displayValueId}` : undefined
              }
              className={cn(
                TRIGGER_VARIANT_CLASS_NAMES[variant],
                triggerToneClassName,
                className,
              )}
              id={id}
              ref={triggerRef}
              type="button"
            />
          }
        >
          {showIcon && <CalendarIcon className="size-3.5 shrink-0" />}
          <TruncatedText
            className="flex-1 text-start"
            id={labelledBy ? displayValueId : undefined}
          >
            {displayLabel}
          </TruncatedText>
          <DateTriggerEnd picker={props} />
        </PopoverTrigger>
      )}
      <PopoverPopup
        {...fieldFocus(props.fieldInput)}
        onBlur={dateDraft.handleBlur}
        initialFocus={
          focusTriggerOnOpen
            ? false
            : () =>
                gridRef.current?.querySelector<HTMLButtonElement>(
                  `[data-date="${openingDate}"]`,
                ) ?? gridRef.current
        }
        // The entry scale would shrink the day cells below their touch and
        // compact sizes while the popup opens.
        className={ANCHORED_POPUP_MOTION.enterUnscaled}
        layer={layer}
        padding="sm"
        side="bottom"
        sideOffset={4}
      >
        <div
          aria-label={labels.dialog}
          className={sizeClassNames.popup}
          data-slot="date-picker-popup"
          role="dialog"
        >
          <PickerHeader
            headingClassName={sizeClassNames.heading}
            label={headerLabel}
            labels={labels.navigation[view]}
            onHeadingClick={handleHeaderClick}
            onNext={handleNext}
            onPrevious={handlePrev}
            view={view}
          />

          {/* View: days */}
          {view === "days" && (
            <>
              <div
                className="grid grid-cols-7 gap-0"
                role="row"
                aria-hidden="true"
              >
                {weekdays.map((weekday) => (
                  <span
                    className={cn(
                      "text-3xs py-1 text-center",
                      weekday.isWeekend
                        ? "text-muted-foreground"
                        : "text-foreground-label",
                    )}
                    key={weekday.label}
                  >
                    {weekday.label}
                  </span>
                ))}
              </div>

              <div
                aria-label={headerLabel}
                className="grid grid-cols-7 gap-0"
                onKeyDown={handleGridKeyDown}
                ref={gridRef}
                role="grid"
                tabIndex={-1}
              >
                {days.map((day) => {
                  const isSelected = day.date === value;
                  const isFocused = day.date === (focusedDate || openingDate);
                  const isUnavailable = isDayDisabled(day.date);

                  return (
                    <button
                      aria-current={day.isToday ? "date" : undefined}
                      aria-disabled={isUnavailable || undefined}
                      aria-label={formatDayLabel(day.date)}
                      aria-selected={isSelected || undefined}
                      className={cn(
                        "flex size-8 items-center justify-center",
                        "rounded-full text-xs",
                        sizeClassNames.day,
                        "focus-visible:ring-ring focus-visible:ring-1 focus-visible:outline-none",
                        // A selected day keeps the primary foreground on the
                        // primary fill even when it is out of range: the
                        // disabled variant would out-rank it.
                        !isSelected && "aria-disabled:text-foreground-disabled",
                        isUnavailable
                          ? "cursor-not-allowed"
                          : "hover:bg-muted cursor-pointer",
                        !day.isCurrentMonth &&
                          !isUnavailable &&
                          "text-muted-foreground",
                        day.isWeekend &&
                          day.isCurrentMonth &&
                          !isUnavailable &&
                          !isSelected &&
                          "text-foreground-label",
                        day.isToday &&
                          !isSelected &&
                          !isUnavailable &&
                          "ring-foreground font-medium ring-1",
                        isSelected &&
                          "bg-primary text-primary-foreground hover:bg-primary/90",
                      )}
                      data-date={day.date}
                      key={day.date}
                      onClick={() => {
                        if (!isUnavailable) {
                          selectDay(day.date);
                        }
                      }}
                      onFocus={() => setFocusedDate(day.date)}
                      role="gridcell"
                      tabIndex={isFocused ? 0 : -1}
                      type="button"
                    >
                      {Number.parseInt(day.date.slice(8), 10)}
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {/* View: months */}
          {view === "months" && (
            <MonthGrid
              currentMonth={selectedMonth}
              currentYear={selectedYear}
              cellClassName={sizeClassNames.cell}
              locale={locale}
              onSelect={handleMonthSelect}
              today={today}
              viewYear={viewYear}
            />
          )}

          {/* View: years */}
          {view === "years" && (
            <YearGrid
              currentYear={selectedYear}
              decadeBase={decadeBase}
              cellClassName={sizeClassNames.cell}
              onSelect={handleYearSelect}
              today={today}
            />
          )}

          {selection.mode === DATE_PICKER_MODE.dateTime && (
            <TimeField
              className="mt-1 border-t pt-1"
              disabled={value === ""}
              label={labels.time}
              locale={locale}
              onChange={handleTimeChange}
              time={selection.time}
            />
          )}

          {!props.fieldInput && (
            <TypedDateField
              mode={selection.mode}
              label={dateInputLabel}
              value={dateDraft.value}
              errorLabel={dateDraft.error}
              onDraftChange={dateDraft.edit}
              onCommit={dateDraft.submit}
            />
          )}

          {/* Bottom row: today + clear */}
          <div className="mt-1 flex items-center gap-1 border-t pt-1">
            <Button
              className="flex-1"
              onClick={() => {
                dateDraft.discard();
                const todayDate = Temporal.PlainDate.from(today);
                setViewMonthOverride({
                  month: todayDate.month - 1,
                  year: todayDate.year,
                });
                setView("days");
              }}
              size="xs"
              variant="ghost"
            >
              {todayLabel}
            </Button>
            {value && !hideClear && (
              <Button
                className="flex-1"
                onClick={() => dateDraft.apply(null)}
                size="xs"
                variant="ghost"
              >
                {clearLabel}
              </Button>
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
};

const DatePickerPopover = (props: DatePickerPopoverProps) => {
  const browserLocale = useHydrationSafeBrowserLocale();
  const today = useHydrationSafeToday(props.getToday ?? getLocalToday);
  const locale = props.locale ?? browserLocale;

  const maxDate =
    props.noFuture && (!props.maxDate || props.maxDate > today)
      ? today
      : props.maxDate;
  if (
    props.editable &&
    props.variant === "field" &&
    props.mode !== DATE_PICKER_MODE.dateTime
  ) {
    return (
      <DateField
        {...props}
        date={normalizeDate(props.value)}
        locale={locale}
        maxDate={maxDate}
        today={today}
      >
        {({ input, ...controls }) => (
          <DatePickerPopoverContent
            {...props}
            {...controls}
            locale={locale}
            maxDate={maxDate}
            today={today}
            fieldInput={input}
            size="touch"
          />
        )}
      </DateField>
    );
  }
  return (
    <DatePickerPopoverContent
      {...props}
      maxDate={maxDate}
      locale={locale}
      today={today}
    />
  );
};

export { DatePickerPopover };
export type { DatePickerPopoverProps };

// ---------------------------------------------------------------------------
// Helper sub-view components (placed after the exported component per convention)
// ---------------------------------------------------------------------------

// -- Header: [<] heading [>] --

const PickerHeader = ({
  headingClassName,
  label,
  labels,
  onHeadingClick,
  onNext,
  onPrevious,
  view,
}: {
  headingClassName: string;
  label: string;
  labels: NavigationLabels;
  onHeadingClick: () => void;
  onNext: () => void;
  onPrevious: () => void;
  view: PickerView;
}) => {
  // The decade is the top level: its heading has nowhere further to go.
  const isTopLevel = view === "years";
  return (
    <div className="flex items-center justify-between gap-1 pb-1">
      <Button
        aria-label={labels.previous}
        onClick={onPrevious}
        size="icon-xs"
        variant="ghost"
      >
        <DirectionalIcon icon={ChevronLeftIcon} />
      </Button>
      <button
        className={cn(
          "text-xs font-medium",
          isTopLevel
            ? "cursor-default"
            : "hover:bg-muted cursor-pointer rounded-md px-2 py-0.5",
          headingClassName,
        )}
        data-slot="date-picker-heading"
        onClick={onHeadingClick}
        tabIndex={isTopLevel ? -1 : 0}
        type="button"
      >
        {label}
      </button>
      <Button
        aria-label={labels.next}
        onClick={onNext}
        size="icon-xs"
        variant="ghost"
      >
        <DirectionalIcon icon={ChevronRightIcon} />
      </Button>
    </div>
  );
};

// -- Month picker grid (4×3) --

const MONTHS_PER_ROW = 3;

const MonthGrid = ({
  locale,
  viewYear,
  currentMonth,
  currentYear,
  cellClassName,
  onSelect,
  today,
}: {
  locale: string;
  cellClassName: string;
  viewYear: number;
  currentMonth: number | null;
  currentYear: number | null;
  onSelect: (month: number) => void;
  today: string;
}) => {
  const labels = useMemo(() => getMonthLabels(locale, "short"), [locale]);
  const now = Temporal.PlainDate.from(today);
  const todayMonth = now.month - 1;
  const todayYear = now.year;

  // Group months into rows of 3 for proper role="row" semantics
  const rows: number[][] = [];
  for (let r = 0; r < 12; r += MONTHS_PER_ROW) {
    rows.push(Array.from({ length: MONTHS_PER_ROW }, (_, c) => r + c));
  }

  return (
    <div className="grid grid-cols-3 gap-1 py-1" role="grid">
      {rows.map((row) => (
        <div className="contents" key={row[0]} role="row">
          {row.map((month) => {
            const isSelected =
              currentMonth !== null &&
              currentYear !== null &&
              month === currentMonth &&
              viewYear === currentYear;
            const isNow = month === todayMonth && viewYear === todayYear;
            return (
              <button
                aria-selected={isSelected || undefined}
                className={cn(
                  "rounded-md px-2 py-1.5 text-xs",
                  cellClassName,
                  "hover:bg-muted cursor-pointer",
                  "focus-visible:ring-ring focus-visible:ring-1 focus-visible:outline-none",
                  isNow && !isSelected && "ring-foreground font-medium ring-1",
                  isSelected &&
                    "bg-primary text-primary-foreground hover:bg-primary/90",
                )}
                key={month}
                onClick={() => onSelect(month)}
                role="gridcell"
                type="button"
              >
                {!/^\d/u.test(labels[month] ?? "") && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "text-3xs me-1 tabular-nums opacity-50",
                      !isSelected && "text-muted-foreground",
                    )}
                  >
                    {month + 1}
                  </span>
                )}
                {labels[month]}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
};

// -- Year picker grid (4×3, decade with context) --

const YEARS_PER_ROW = 3;

const YearGrid = ({
  decadeBase,
  currentYear,
  cellClassName,
  onSelect,
  today,
}: {
  decadeBase: number;
  cellClassName: string;
  currentYear: number | null;
  onSelect: (year: number) => void;
  today: string;
}) => {
  const todayYear = Temporal.PlainDate.from(today).year;
  // Show decade - 1 through decade + 10 (12 items)
  const startYear = decadeBase - 1;

  const rows: number[][] = [];
  for (let r = 0; r < DECADE_SIZE; r += YEARS_PER_ROW) {
    rows.push(
      Array.from(
        { length: Math.min(YEARS_PER_ROW, DECADE_SIZE - r) },
        (_, c) => r + c,
      ),
    );
  }

  return (
    <div className="grid grid-cols-3 gap-1 py-1" role="grid">
      {rows.map((row) => (
        <div className="contents" key={row[0]} role="row">
          {row.map((i) => {
            const year = startYear + i;
            const isOutside = i === 0 || i === DECADE_SIZE - 1;
            const isSelected = currentYear !== null && year === currentYear;
            const isNow = year === todayYear;
            return (
              <button
                aria-selected={isSelected || undefined}
                className={cn(
                  "rounded-md px-2 py-1.5 text-xs",
                  cellClassName,
                  "hover:bg-muted cursor-pointer",
                  "focus-visible:ring-ring focus-visible:ring-1 focus-visible:outline-none",
                  isOutside && !isSelected && "text-muted-foreground",
                  isNow && !isSelected && "ring-foreground font-medium ring-1",
                  isSelected &&
                    "bg-primary text-primary-foreground hover:bg-primary/90",
                )}
                key={year}
                onClick={() => onSelect(year)}
                role="gridcell"
                type="button"
              >
                {year}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
};

type DatePickerDraftOptions = {
  value: string;
  picker: DatePickerPopoverContentProps;
  onChange: (date: string | null) => void;
};

const useDatePickerDraft = ({
  value,
  picker,
  onChange,
}: DatePickerDraftOptions) => {
  const [draft, setDraft] = useState<{
    baseValue: string;
    value: string;
  } | null>(null);
  // Applying can move focus before React renders the cleared draft. Disarm that stale blur synchronously.
  const commitStatus = useRef<"pending" | "consumed">("consumed");
  const hasDraft = draft?.baseValue === value;
  const inputValue = hasDraft ? draft.value : value;
  // Construct the regional reader only when someone types into the popup.
  const language = picker.fieldLabels?.language ?? picker.locale;
  const reader = useMemo(
    () => (hasDraft ? dateReader(picker.locale, language) : null),
    [hasDraft, picker.locale, language],
  );
  const reading =
    reader?.read(inputValue, picker.today, picker.yearlessDate) ?? null;
  const error = dateInputProblem(reading, picker);
  const nextDate = reading?.type === "date" ? reading.value : null;
  const discard = () => {
    commitStatus.current = "consumed";
    setDraft(null);
  };
  const apply = (next: string | null) => {
    discard();
    onChange(next);
  };
  const commit = () => {
    if (commitStatus.current !== "pending" || error !== null || !hasDraft) {
      return;
    }
    if ((nextDate ?? "") === value) {
      discard();
      return;
    }
    apply(nextDate);
  };
  return {
    value: inputValue,
    error,
    edit: (next: string) => {
      commitStatus.current = "pending";
      setDraft({ baseValue: value, value: next });
    },
    discard,
    apply,
    submit: () => {
      if (error === null && hasDraft) {
        apply(nextDate);
      }
    },
    handleBlur: (event: React.FocusEvent<HTMLDivElement>) => {
      if (event.currentTarget.contains(event.relatedTarget)) {
        return;
      }
      commit();
    },
  };
};

type TypedDateFieldProps = {
  mode: DatePickerMode;
  label: string | undefined;
  value: string;
  errorLabel: string | null;
  onDraftChange: (date: string) => void;
  onCommit: () => void;
};

const TypedDateField = ({
  mode,
  label,
  value,
  errorLabel,
  onDraftChange,
  onCommit,
}: TypedDateFieldProps) => {
  const id = useId();
  const invalid = errorLabel !== null;
  if (!label || mode !== DATE_PICKER_MODE.date) {
    return null;
  }
  return (
    <div className="mt-2 flex flex-col gap-1">
      <label htmlFor={id} className="text-xs">
        {label}
      </label>
      <Input
        id={id}
        value={value}
        placeholder="YYYY-MM-DD"
        dir="ltr"
        aria-invalid={invalid}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onChange={(event) => onDraftChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) {
            return;
          }
          event.preventDefault();
          onCommit();
        }}
      />
      {invalid && (
        <p id={`${id}-error`} role="alert" className="text-destructive text-xs">
          {errorLabel}
        </p>
      )}
    </div>
  );
};
