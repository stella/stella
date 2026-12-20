"use client";

import type * as React from "react";

import { Input as InputPrimitive } from "@base-ui/react/input";

import { isStructuredInputType, useContentDir } from "../hooks/use-content-dir";
import { SearchIcon } from "../icons";
import { CONTROL_SIZE } from "../lib/control-size";
import type { ControlSize } from "../lib/control-size";
import { cn } from "../lib/utils";
import {
  INLINE_FIELD_CLASS_NAME,
  INPUT_CONTROL_CLASS_NAME,
  INPUT_ELEMENT_CLASS_NAME,
  INPUT_SIZE_CLASS_NAMES,
} from "./input-control";

type InputProps = Omit<
  InputPrimitive.Props & React.RefAttributes<HTMLInputElement>,
  "size" | "style" | "type"
> & {
  // A file input paints untranslatable browser chrome; `FileInput` owns it.
  type?: Exclude<React.HTMLInputTypeAttribute, "file"> | undefined;
  size?: ControlSize | number;
  style?: React.CSSProperties;
  unstyled?: boolean;
  /**
   * A borderless field in a line of text: it edits a value where it is read,
   * with no box until focused and the parent's type, leading and colour. See
   * `INLINE_FIELD_CLASS_NAME`.
   */
  inline?: boolean;
  nativeInput?: boolean;
};

/**
 * The wrapper's own classes. An `unstyled` control draws no box but is still a
 * flex line, as every control is: the text box stretches across whatever
 * height a caller gives the wrapper (see `INPUT_CONTROL_CLASS_NAME`).
 */
const controlClassName = ({
  inline,
  unstyled,
}: {
  inline: boolean;
  unstyled: boolean;
}): string => {
  if (inline) {
    return "relative inline-flex w-full";
  }
  if (unstyled) {
    return "inline-flex";
  }
  return INPUT_CONTROL_CLASS_NAME;
};

const Input = ({
  className,
  size = CONTROL_SIZE.default,
  unstyled = false,
  inline = false,
  nativeInput = false,
  dir,
  onChange,
  ...props
}: InputProps) => {
  const controlSize = typeof size === "number" ? CONTROL_SIZE.default : size;
  const contentDir = useContentDir({
    // Structured/neutral-value types (token, URL, number, date…) stay LTR
    // unless the caller forces a direction; only free-text resolves by content.
    dir: dir ?? (isStructuredInputType(props.type) ? "ltr" : undefined),
    value: props.value,
    defaultValue: props.defaultValue,
  });
  // Typed as the Base UI handler so the merged handler stays assignable to
  // both the native <input> (via React's handler bivariance) and InputPrimitive.
  const handleChange: NonNullable<InputProps["onChange"]> = (event) => {
    contentDir.trackValue(event.currentTarget.value);
    onChange?.(event);
  };
  // The grouped icon sits beside the input. A native label makes it a focus target.
  const Control = unstyled && props.type === "search" ? "label" : "span";
  const inputClassName = cn(
    inline ? INLINE_FIELD_CLASS_NAME : INPUT_ELEMENT_CLASS_NAME,
    !inline && INPUT_SIZE_CLASS_NAMES[controlSize],
    unstyled && !inline && "px-0",
    props.type === "search" && !unstyled && "ps-8",
    props.type === "search" &&
      "[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none [&::-webkit-search-results-button]:appearance-none [&::-webkit-search-results-decoration]:appearance-none",
  );

  return (
    <Control
      className={cn(controlClassName({ inline, unstyled }), className)}
      data-size={size}
      data-slot="input-control"
      dir={contentDir.dir}
    >
      {props.type === "search" && (
        <SearchIcon
          aria-hidden="true"
          className={cn(
            "text-muted-foreground size-3.5",
            unstyled
              ? "ms-2.5 me-2 shrink-0 cursor-text self-center"
              : "pointer-events-none absolute start-2.5 top-1/2 z-1 -translate-y-1/2",
          )}
          data-slot="input-search-icon"
        />
      )}
      {nativeInput ? (
        <input
          className={inputClassName}
          data-slot="input"
          size={typeof size === "number" ? size : undefined}
          {...props}
          dir={contentDir.dir}
          onChange={handleChange}
        />
      ) : (
        <InputPrimitive
          className={inputClassName}
          data-slot="input"
          size={typeof size === "number" ? size : undefined}
          {...props}
          dir={contentDir.dir}
          onChange={handleChange}
        />
      )}
    </Control>
  );
};

export { Input, type InputProps };
