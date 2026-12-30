"use client";

import type { ReactNode } from "react";

import { ChevronDownIcon } from "../icons";
import { cn } from "../lib/utils";
import { COMPOSER_KEEP_TEXT_FOCUS_HANDLERS } from "./composer-focus";
import {
  COMPOSER_STATUS_ROW_CENTERED_CLASS,
  COMPOSER_STATUS_ROW_CLASS,
} from "./composer-tokens";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "./menu";
import { TruncatedText } from "./truncated-text";

export {
  COMPOSER_CONTROL_BUTTON_SIZE,
  COMPOSER_TEXT_CLASS,
  COMPOSER_SEND_BUTTON_CLASS,
  COMPOSER_PICKER_TRIGGER_CLASS,
  COMPOSER_STATUS_ROW_CENTERED_CLASS,
  COMPOSER_STATUS_ROW_CLASS,
} from "./composer-tokens";

type ComposerStatusRowProps = {
  /** Left cluster: matter picker, web-search / anonymize toggles, ... */
  start?: ReactNode | undefined;
  /** End slot, pinned to the far edge (e.g. the context meter). */
  end?: ReactNode | undefined;
  /**
   * Middle slot, centered on the row (e.g. scroll to the latest message).
   * With it the row becomes three columns whose sides share the remaining
   * width equally, so the middle stays centered and never covers a control.
   * The row is a size container, so the middle can drop its label when the
   * row is narrow (`@md:` variants).
   */
  center?: ReactNode | undefined;
  className?: string | undefined;
};

/**
 * The rendered status row is the `composer-status` container: the same row
 * renders under the wide main chat and in a narrow side pane, so a control
 * that compacts itself queries the row's width (`@max-xl/composer-status:`),
 * not the viewport's. A loading view's row draws no such control.
 */
const COMPOSER_STATUS_CONTAINER_CLASS = "@container/composer-status";

/**
 * The slim status row rendered beneath a composer box: a `text-xs` row with
 * a start cluster and an end slot pinned to the far edge. Shared by every
 * surface so the shell can never drift. Renders nothing when both slots are
 * empty, so a surface with no per-send controls shows no row. Pressing one
 * of its buttons while typing keeps the text focused, as the box's own
 * buttons do.
 */
export const ComposerStatusRow = ({
  start,
  end,
  center,
  className,
}: ComposerStatusRowProps) => {
  if (start === undefined && end === undefined && center === undefined) {
    return null;
  }

  if (center !== undefined) {
    return (
      <div
        className={cn(
          COMPOSER_STATUS_ROW_CENTERED_CLASS,
          COMPOSER_STATUS_CONTAINER_CLASS,
          className,
        )}
        {...COMPOSER_KEEP_TEXT_FOCUS_HANDLERS}
      >
        <div className="flex min-w-0 items-center">{start}</div>
        <div className="flex items-center justify-center">{center}</div>
        <div className="flex min-w-0 items-center justify-end">{end}</div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        COMPOSER_STATUS_ROW_CLASS,
        COMPOSER_STATUS_CONTAINER_CLASS,
        className,
      )}
      {...COMPOSER_KEEP_TEXT_FOCUS_HANDLERS}
    >
      {start}
      {end !== undefined && <div className="ms-auto min-w-0">{end}</div>}
    </div>
  );
};

export type ComposerPickerOption<Value extends string> = {
  label: string;
  value: Value;
};

type ComposerPickerProps<Value extends string> = {
  /** What is being chosen, e.g. "Jurisdiction"; read before the current choice. */
  ariaLabel: string;
  /** The glyph before the current choice, sized `size-3` by the trigger. */
  icon: ReactNode;
  onChange: (value: Value) => void;
  options: readonly ComposerPickerOption<Value>[];
  value: Value;
};

/**
 * One choice among a few in the status row under a composer box: the
 * trigger the chat's matter picker renders, with a radio menu behind it.
 * Every picker under a box renders through this so the row reads as one
 * kind of control.
 */
export const ComposerPicker = <Value extends string>({
  ariaLabel,
  icon,
  onChange,
  options,
  value,
}: ComposerPickerProps<Value>) => {
  const currentLabel =
    options.find((option) => option.value === value)?.label ?? value;

  return (
    <Menu>
      <MenuTrigger
        appearance="caption"
        aria-label={`${ariaLabel} · ${currentLabel}`}
      >
        <span className="flex size-3 shrink-0 items-center justify-center [&>svg]:size-3">
          {icon}
        </span>
        <TruncatedText hint={false}>{currentLabel}</TruncatedText>
        <ChevronDownIcon
          aria-hidden="true"
          className="size-3 shrink-0 opacity-70"
        />
      </MenuTrigger>
      <MenuPopup align="start" sideOffset={6}>
        <MenuRadioGroup value={value}>
          {options.map((option) => (
            <MenuRadioItem
              closeOnClick
              key={option.value}
              onClick={() => onChange(option.value)}
              value={option.value}
            >
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
};
