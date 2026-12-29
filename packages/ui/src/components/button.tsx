"use client";

import {
  type ButtonHTMLAttributes,
  Fragment,
  isValidElement,
  type ReactNode,
  use,
  useCallback,
  useId,
} from "react";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { panic } from "better-result";

import { CornerDownLeftIcon } from "../icons";
import {
  blockDisabledActivation,
  blockDisabledKeyActivation,
  BUTTON_DISPOSITION,
  resolveButtonDisposition,
} from "../lib/button-disposition";
import { rendersNothing } from "../lib/renders-nothing";
import { hasTooltipContent } from "../lib/tooltip-content";
import { TOUCH_TARGET_CLASS } from "../lib/touch-target";
import { cn } from "../lib/utils";
import { cva } from "../lib/variants";
import {
  BUTTON_BASE_CLASS,
  BUTTON_DEFAULT_SIZE,
  BUTTON_LAYOUT_CLASS_NAMES,
  BUTTON_SIZE_CLASS_NAMES,
  BUTTON_VARIANT_CLASS_NAMES,
} from "./button-classes";
import {
  BUTTON_PLAIN_VARIANT,
  type ButtonContract,
  type ButtonSize,
  type ButtonVariant,
} from "./button.shared";
import { DecisionFooterContext } from "./decision-bar.shared";
import { DirectionalIcon } from "./directional-icon";
import { Loader } from "./loader";
import { renderTooltipTrigger } from "./tooltip-trigger-helper";
import { TruncatedTextFace } from "./truncated-text-face";

/**
 * Disabled styling for a button that is only `aria-disabled`.
 *
 * The `disabled:` utilities below are CSS `:disabled`, which cannot match an
 * element that carries no native `disabled` attribute, and `pointer-events-none`
 * is deliberately not repeated: that rule is the reason a disabled button's
 * tooltip can never open. Matches the treatment `disabled:opacity-64` gives, and
 * swaps the cursor so the control still reads as unavailable on hover.
 */
const buttonAccessibleDisabledClass = "cursor-not-allowed opacity-64";

/**
 * Press feedback: the button gives slightly under the pointer.
 *
 * Applied by `Button` only while it can act, so a disabled or loading button
 * never appears to respond. `scale` is its own property in Tailwind v4, so it
 * composes with a caller's `translate` (a vertically centred icon button) and
 * the transition names only the transform family. Menu rows and link-styled
 * buttons keep the treatment of their surface instead.
 */
const buttonPressClass =
  "motion-safe:transition-transform motion-safe:duration-150 ease-out motion-safe:active:scale-[0.98]";

const buttonVariants = cva(BUTTON_BASE_CLASS, {
  // An inline button is a word in a sentence: a hover fill behind it would
  // read as a box the line does not have. The quiet variants keep their
  // text treatment and drop the fill.
  compoundVariants: [
    {
      className: "[:hover:not([data-pressed])]:bg-transparent",
      size: "inline",
      variant: [
        "destructive-ghost",
        "ghost",
        "link",
        "muted",
        "muted-destructive",
      ],
    },
    // A link set in running text is underlined like the links beside it,
    // not only under the pointer.
    {
      className: "underline",
      size: "inline",
      variant: "link",
    },
  ],
  defaultVariants: {
    size: BUTTON_DEFAULT_SIZE,
    variant: "default",
  },
  variants: {
    size: BUTTON_SIZE_CLASS_NAMES,
    layout: BUTTON_LAYOUT_CLASS_NAMES,
    variant: BUTTON_VARIANT_CLASS_NAMES,
  },
});

/**
 * `plain` (./button.shared.ts) on the web. It bypasses `buttonVariants` and
 * its box, border, type and press motion instead of undoing them class by
 * class, and keeps the disabled disposition, the tooltip, the focus ring and
 * the shared coarse-pointer touch reach (`TOUCH_TARGET_CLASS`).
 * It lays out like a native button (`inline-block`, content flowing from the
 * start), so a card's children stack as they would in a `div`; `className`
 * places it (`w-full`, `block`). `shape` gives it the outline its focus ring
 * follows. Like a native button it does not dim when disabled: the content
 * says it is unavailable.
 *
 * Selected, it draws the inset edge the other variants draw, as an outline
 * inside the box: an outline paints above the content, so a card's own
 * surface cannot cover it the way it would cover an inset shadow.
 */
const BUTTON_PLAIN_CLASS = cn(
  "focus-visible:ring-ring focus-visible:ring-offset-background data-pressed:outline-primary/48 relative inline-block max-w-full cursor-pointer text-start outline-none focus-visible:ring-2 focus-visible:ring-offset-1 disabled:cursor-default data-pressed:outline-2 data-pressed:-outline-offset-2 data-pressed:outline-solid",
  TOUCH_TARGET_CLASS,
);

/**
 * The outline a plain button's focus ring follows, matching its content:
 * `box` for a card, row or block of text (the container radius), `round` for
 * an avatar, a dot or a pill.
 */
const BUTTON_PLAIN_SHAPE_CLASS = {
  box: "rounded-lg",
  round: "rounded-full",
} as const;

type ButtonPlainShape = keyof typeof BUTTON_PLAIN_SHAPE_CLASS;

/**
 * Where the focus ring is drawn. `outside` (the default) rings the box with a
 * gap; `inside` draws it within the box, for a target that fills a clipping
 * container (an `overflow-hidden` card, a table cell, a thumbnail grid) where
 * an outside ring would be cut off.
 *
 * Inside, the ring is an outline, not an inset shadow: a box's own shadow
 * paints below its content, so an image or a filled cell covering the box
 * would hide it, while an outline paints above.
 *
 * `container` draws none: the container this button fills shows its focus,
 * around everything it holds, and a second ring here would double it.
 */
type ButtonFocusRing = "outside" | "inside" | "container";

const BUTTON_FOCUS_RING_INSIDE_CLASS =
  "focus-visible:ring-0 focus-visible:ring-offset-0 focus-visible:outline-ring focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid";

const BUTTON_FOCUS_RING_CLASS = {
  container: "focus-visible:ring-0 focus-visible:ring-offset-0",
  inside: BUTTON_FOCUS_RING_INSIDE_CLASS,
  outside: undefined,
} as const satisfies Record<ButtonFocusRing, string | undefined>;

/** What a button's box holds: a glyph alone, or a visible label. */
const BUTTON_CONTENT = {
  icon: "icon",
  text: "text",
} as const;

/**
 * An icon size is a square that fits a glyph and no label, so the button shows
 * no text, and its accessible name doubles as its tooltip. A text size shows
 * its own label and gets a tooltip only from an explicit `tooltip`: an implicit
 * one would repeat or contradict the label, and because a tooltip opens on
 * focus, it would take the first Escape from a popover or dialog that focuses
 * the button.
 *
 * Icon sizes are exactly the `icon`-prefixed ones; the type below enforces it,
 * because the `icon-button-requires-tooltip` lint rule reads the same prefix.
 */
const BUTTON_SIZE_CONTENT = {
  chip: BUTTON_CONTENT.text,
  default: BUTTON_CONTENT.text,
  icon: BUTTON_CONTENT.icon,
  "icon-lg": BUTTON_CONTENT.icon,
  "icon-round": BUTTON_CONTENT.icon,
  "icon-sm": BUTTON_CONTENT.icon,
  "icon-xl": BUTTON_CONTENT.icon,
  "icon-2xs": BUTTON_CONTENT.icon,
  "icon-xs": BUTTON_CONTENT.icon,
  inline: BUTTON_CONTENT.text,
  "inspector-row": BUTTON_CONTENT.text,
  lg: BUTTON_CONTENT.text,
  row: BUTTON_CONTENT.text,
  sm: BUTTON_CONTENT.text,
  touch: BUTTON_CONTENT.text,
  xl: BUTTON_CONTENT.text,
  xs: BUTTON_CONTENT.text,
} as const satisfies {
  [Size in ButtonSize]: Size extends `icon${string}`
    ? typeof BUTTON_CONTENT.icon
    : typeof BUTTON_CONTENT.text;
};

/**
 * A button never grows past its container (`max-w-full` on every variant).
 * A one-line text label is cut to fit with an ellipsis; the button's
 * accessible name keeps the whole text, and `tooltip` can show it. The label
 * is a `TruncatedText` without its own hint: a tooltip root in every button's
 * label would cost every screen with many buttons. `layout="wrap"` lets a
 * label take several lines instead. An inline button is a word in a sentence
 * and a plain button lays out its own content, so neither has a one-line
 * label to cut.
 */

const cutsLabel = ({
  layout,
  size,
  variant,
}: {
  layout: keyof typeof BUTTON_LAYOUT_CLASS_NAMES | undefined;
  size: ButtonSize | null | undefined;
  variant: ButtonVariant | null | undefined;
}): boolean =>
  layout === undefined &&
  variant !== BUTTON_PLAIN_VARIANT &&
  variant !== "link" &&
  size !== "inline" &&
  BUTTON_SIZE_CONTENT[size ?? BUTTON_DEFAULT_SIZE] === BUTTON_CONTENT.text;

/**
 * Each run of adjacent text among the children, cut to the button's width.
 * Adjacent text (`Save {count} files`) stays one run, as it is one flex item
 * in the button's box; children React renders as nothing (`null`, `false`)
 * do not split it. Every other child keeps its place in a fragment keyed by
 * its own key, or by its position when it has none, so keyed children keep
 * their state when they move.
 */
const containedLabel = (children: ReactNode): ReactNode => {
  const items: readonly ReactNode[] = Array.isArray(children)
    ? children
    : [children];
  const parts: ReactNode[] = [];
  let run: (string | number)[] = [];
  const closeRun = () => {
    if (run.length > 0) {
      parts.push(
        <TruncatedTextFace
          data-slot="button-label"
          key={`label:${String(parts.length)}`}
        >
          {run}
        </TruncatedTextFace>,
      );
      run = [];
    }
  };
  for (const child of items) {
    if (child === null || child === undefined || typeof child === "boolean") {
      continue;
    }
    if (typeof child === "string" || typeof child === "number") {
      run.push(child);
      continue;
    }
    closeRun();
    const key =
      isValidElement(child) && child.key !== null
        ? `key:${child.key}`
        : `part:${String(parts.length)}`;
    parts.push(<Fragment key={key}>{child}</Fragment>);
  }
  closeRun();
  return parts;
};

const implicitTooltip = (
  size: ButtonSize | null | undefined,
  accessibleName: string | undefined,
): string | undefined => {
  const content = BUTTON_SIZE_CONTENT[size ?? BUTTON_DEFAULT_SIZE];
  switch (content) {
    case BUTTON_CONTENT.icon:
      return accessibleName;
    case BUTTON_CONTENT.text:
      return undefined;
    default:
      content satisfies never;
      return panic(`Unhandled button content: ${String(content)}`);
  }
};

/**
 * `selected` (./button.shared.ts) sets `data-pressed`, which every variant
 * paints. The ARIA state (`aria-pressed`, `aria-checked`, `aria-current` or
 * `aria-selected`) stays the caller's. For a set of mutually exclusive
 * options prefer `ToggleGroup`, which owns that state.
 */
type ButtonProps = Omit<ButtonContract, "children" | "disabled"> & {
  layout?: keyof typeof BUTTON_LAYOUT_CLASS_NAMES;
  tooltip?: ReactNode;
  /**
   * Whether Enter in the field beside the button sends what is written there
   * now: pass whether the field holds something to send. The button then ends
   * in the Enter arrow (an icon button shows it as its icon) and says so to
   * assistive technology, except while it cannot act.
   */
  enterSends?: boolean | undefined;
  /**
   * Why the button cannot act right now, in the reader's terms ("Type a
   * message to send it."). While `disabled`, it is the button's tooltip, in
   * place of `tooltip`, and the button stays hoverable and focusable
   * (`aria-disabled`) with activation blocked, so whoever reaches for it
   * learns what to do. The `disabled-control-needs-reason` rule asks for it
   * on every disabled Button.
   */
  disabledReason?: ReactNode;
  /**
   * While `disabled` and still focusable (it has a `disabledReason` or a
   * tooltip), the button keeps its presses: it reads as unavailable
   * (`aria-disabled`, dimmed, the reason as its tooltip and description) but
   * its pointer and key handlers still run. For a control whose
   * press is itself the way out of the disabled state (a press that unlocks
   * editing, or reports the attempt). A loading button never takes presses.
   */
  pressableWhenDisabled?: boolean | undefined;
  focusRing?: ButtonFocusRing | undefined;
  /** `variant="plain"` only: the outline its focus ring follows. */
  shape?: ButtonPlainShape | undefined;
  "data-accessible-disabled"?: "";
} & useRender.ComponentProps<"button">;

type ButtonDescriptionOptions = {
  disabled: ButtonProps["disabled"];
  disabledReason: ButtonProps["disabledReason"];
  describedBy: ButtonProps["aria-describedby"];
  render: ButtonProps["render"];
};

const useButtonDescription = ({
  disabled,
  disabledReason,
  describedBy,
  render,
}: ButtonDescriptionOptions) => {
  const id = useId();
  const hasReason = disabled === true && hasTooltipContent(disabledReason);
  const plainReason =
    typeof disabledReason === "string" || typeof disabledReason === "number";
  // Base UI merges an explicit render element's attributes last. Read the
  // final DOM attribute so both descriptions survive that merge.
  const ref = useCallback(
    (button: HTMLElement | null) => {
      if (!button || !hasReason || render === undefined) {
        return undefined;
      }
      const previous = button.getAttribute("aria-describedby");
      const merged = [
        ...new Set(
          `${describedBy ?? ""} ${previous ?? ""} ${id}`.trim().split(/\s+/u),
        ),
      ].join(" ");
      button.setAttribute("aria-describedby", merged);
      return () => {
        if (button.getAttribute("aria-describedby") !== merged) {
          return;
        }
        if (previous === null) {
          button.removeAttribute("aria-describedby");
        } else {
          button.setAttribute("aria-describedby", previous);
        }
      };
    },
    [describedBy, hasReason, id, render],
  );
  return {
    ref: hasReason && render !== undefined ? ref : null,
    describedBy:
      hasReason && render === undefined
        ? [describedBy, id].filter(Boolean).join(" ")
        : describedBy,
    popupId: hasReason && !plainReason ? id : undefined,
    text: hasReason && plainReason ? { id, value: disabledReason } : undefined,
  };
};

const buttonVariant = (
  variant: ButtonProps["variant"],
  size: ButtonProps["size"],
  footer: boolean,
) => {
  if (footer && variant === "ghost" && !size?.startsWith("icon")) {
    return "outline";
  }
  return variant ?? (size === "inline" ? "link" : undefined);
};

const Button = (buttonProps: ButtonProps) => {
  const {
    className,
    variant: variantProp,
    size,
    render,
    layout,
    loading,
    icon,
    children,
    disabled,
    enterSends,
    disabledReason,
    pressableWhenDisabled,
    tooltip,
    selected,
    focusRing = "outside",
    shape = "box",
    "data-accessible-disabled": accessibleDisabled,
    ...props
  } = buttonProps;
  // An inline action with no variant reads as a link in its sentence; the
  // filled default would paint a box the line does not have.
  const variant = buttonVariant(variantProp, size, use(DecisionFooterContext));
  const typeValue: ButtonHTMLAttributes<HTMLButtonElement>["type"] = render
    ? undefined
    : "button";
  // Same value `renderTooltipTrigger` mounts below, so the disposition and the
  // popup cannot disagree about whether this button has a tooltip.
  const tooltipContent =
    disabled === true && disabledReason !== undefined
      ? disabledReason
      : (tooltip ?? implicitTooltip(size, props["aria-label"] ?? props.title));
  const description = useButtonDescription({
    disabled,
    disabledReason,
    describedBy: props["aria-describedby"],
    render,
  });
  const disposition = resolveButtonDisposition({
    disabled,
    loading,
    tooltip: tooltipContent,
  });
  const isAccessibleDisabled =
    disposition === BUTTON_DISPOSITION.accessibleDisabled;
  const isActivationPreservingDisabled = accessibleDisabled !== undefined;
  const enterKey = enterKeyParts({
    disabled,
    disposition,
    enterSends,
    loading,
  });
  const blocksActivation =
    isAccessibleDisabled &&
    (pressableWhenDisabled !== true || loading === true);

  const buttonPropsWithDescription = {
    ...props,
    "aria-describedby": description.describedBy,
  };
  const defaultProps = {
    children: buttonContent({
      ...withEnterArrow({
        icon,
        label: cutsLabel({ layout, size, variant })
          ? containedLabel(children)
          : children,
        shown: enterKey.arrow,
        size,
      }),
      loading,
    }),
    className: cn(
      variant === BUTTON_PLAIN_VARIANT
        ? cn(BUTTON_PLAIN_CLASS, BUTTON_PLAIN_SHAPE_CLASS[shape], className)
        : cn(
            disposition === BUTTON_DISPOSITION.enabled &&
              !isActivationPreservingDisabled &&
              size !== "row" &&
              size !== "inline" &&
              variant !== "link" &&
              buttonPressClass,
            buttonVariants({ className, size, variant, layout }),
          ),
      BUTTON_FOCUS_RING_CLASS[focusRing],
      (isAccessibleDisabled || isActivationPreservingDisabled) &&
        buttonAccessibleDisabledClass,
    ),
    "data-slot": "button",
    "data-pressed": selected === true ? "" : undefined,
    "aria-busy": loading || undefined,
    "aria-keyshortcuts": enterKey.shortcut,
    ...(isAccessibleDisabled || isActivationPreservingDisabled
      ? { "aria-disabled": true, "data-disabled": "", tabIndex: 0 }
      : { disabled: disposition === BUTTON_DISPOSITION.nativeDisabled }),
    "data-accessible-disabled": accessibleDisabled,
    type: typeValue,
  };

  // The blockers are merged last so they run first and can stop the caller's
  // own handlers via `preventBaseUIHandler`; without them an `aria-disabled`
  // button would still click, still submit its form, and still fire onKeyDown.
  const button = useRender({
    defaultTagName: "button",
    ref: description.ref,
    props: blocksActivation
      ? mergeProps<"button">(defaultProps, buttonPropsWithDescription, {
          onClick: blockDisabledActivation,
          onKeyDown: blockDisabledKeyActivation,
          onKeyUp: blockDisabledKeyActivation,
          onMouseDown: blockDisabledActivation,
          onPointerDown: blockDisabledActivation,
        })
      : mergeProps<"button">(defaultProps, buttonPropsWithDescription),
    render,
  });

  const trigger = renderTooltipTrigger({
    tooltip: tooltipContent,
    trigger: button,
    keepTriggerMounted: Object.hasOwn(buttonProps, "disabledReason"),
    popupDescriptionId: description.popupId,
  });
  return (
    <>
      {trigger}
      {description.text && (
        <span hidden id={description.text.id}>
          {description.text.value}
        </span>
      )}
    </>
  );
};

/**
 * The button's icon and label with the Enter arrow, which is hidden where
 * there is no keyboard to press it on. An icon button has room for one icon,
 * so the arrow stands in for its own, which stays for assistive technology
 * (it may hold the button's name); words keep their place before the arrow.
 */
function withEnterArrow({
  icon,
  label,
  shown,
  size,
}: {
  icon: ReactNode;
  label: ReactNode;
  shown: boolean;
  size: ButtonSize | null | undefined;
}): { icon: ReactNode; label: ReactNode } {
  if (!shown) {
    return { icon, label };
  }
  const isIcon =
    BUTTON_SIZE_CONTENT[size ?? BUTTON_DEFAULT_SIZE] === BUTTON_CONTENT.icon;
  const arrow = (
    <span
      aria-hidden
      className="contents pointer-coarse:hidden"
      data-slot="button-enter-arrow"
    >
      <DirectionalIcon
        className={cn(
          !isIcon && "opacity-70",
          // The round send button's icons are drawn at this size.
          size === "icon-round" && "size-3.5",
        )}
        icon={CornerDownLeftIcon}
      />
    </span>
  );
  if (!isIcon) {
    return {
      icon,
      label: (
        <>
          {label}
          {arrow}
        </>
      ),
    };
  }
  return {
    icon: undefined,
    label: (
      <>
        <span
          className="sr-only pointer-coarse:not-sr-only pointer-coarse:contents"
          data-slot="button-replaced-icon"
        >
          {icon}
          {label}
        </span>
        {arrow}
      </>
    ),
  };
}

/**
 * How a button says that Enter presses it. The arrow stays while loading, so
 * the button holds its width; the shortcut is announced only while it acts.
 */
function enterKeyParts({
  disabled,
  disposition,
  enterSends,
  loading,
}: {
  disabled: boolean | undefined;
  disposition: ReturnType<typeof resolveButtonDisposition>;
  enterSends: boolean | undefined;
  loading: boolean | undefined;
}) {
  if (enterSends !== true || (disabled === true && loading !== true)) {
    return { arrow: false, shortcut: undefined };
  }
  return {
    arrow: true,
    shortcut: disposition === BUTTON_DISPOSITION.enabled ? "Enter" : undefined,
  };
}

/**
 * What the button shows. Loading never changes its width: with an `icon`,
 * the loader takes the icon's place; without one, the label (already cut to
 * the button's width where it is cut) stays in place but transparent (still
 * the accessible name) and the loader sits over its centre, so a row of
 * buttons does not shift when one starts saving.
 */
function buttonContent({
  icon,
  label,
  loading,
}: {
  icon: ReactNode;
  label: ReactNode;
  loading: boolean | undefined;
}): ReactNode {
  if (!loading) {
    return (
      <>
        {icon}
        {label}
      </>
    );
  }
  const hasIcon = !rendersNothing(icon);
  const loader = (
    <Loader
      animation="none"
      className={cn(
        "[transition:opacity_150ms_ease-out,scale_320ms_var(--ease-spring)] motion-reduce:transition-none starting:scale-50 starting:opacity-0",
        !hasIcon && "absolute inset-0 m-auto",
      )}
      data-slot="button-loader"
      size="sm"
      variant="decorative"
    />
  );
  if (hasIcon) {
    return (
      <>
        {loader}
        {label}
      </>
    );
  }
  return (
    <>
      <span
        className="inline-flex min-w-0 items-center gap-[inherit] opacity-0"
        data-slot="button-loading-label"
      >
        {label}
      </span>
      {loader}
    </>
  );
}

/**
 * The run is the visible target, ringed while its button has keyboard focus
 * (per line, so a wrapped run rings each line).
 */
const BUTTON_TEXT_RUN_CLASS =
  "has-focus-visible:ring-ring cursor-pointer rounded-xs box-decoration-clone select-text has-focus-visible:ring-2 has-disabled:cursor-not-allowed has-disabled:opacity-64";

/**
 * How a run shows it can be pressed: underlined like a link, or `plain`, by
 * what it holds (a claim's text mark, which draws its own line), as a plain
 * Button's look is its content.
 */
const BUTTON_TEXT_RUN_VARIANT_CLASS = {
  link: "underline underline-offset-2 hover:decoration-2",
  plain: "",
} as const;

type ButtonTextRunVariant = keyof typeof BUTTON_TEXT_RUN_VARIANT_CLASS;

// Visually hidden but focusable: the run, not this box, shows the focus.
const BUTTON_TEXT_RUN_TARGET_CLASS =
  "absolute size-px overflow-hidden whitespace-nowrap [clip-path:inset(50%)]";

/**
 * A run with no box can anchor no tooltip or popup, and carries no variant,
 * size or icon: its text is its look.
 */
type ButtonTextRunProps = Omit<
  ButtonProps,
  | "children"
  | "className"
  | "enterSends"
  | "focusRing"
  | "icon"
  | "loading"
  | "render"
  | "selected"
  | "shape"
  | "size"
  | "tooltip"
  | "variant"
> & {
  children: ReactNode;
  className?: string | undefined;
  /** `link` unless the run holds a text mark that draws its own line. */
  variant?: ButtonTextRunVariant | undefined;
} & (
    | { disabled?: false | undefined }
    | { disabledReason: NonNullable<ReactNode> }
  );

/** The selection as a press on a run began, by label. */
const selectionAtPress = new WeakMap<HTMLLabelElement, string>();

const selectionText = (label: HTMLLabelElement): string => {
  const selection = label.ownerDocument.getSelection();
  return selection === null || selection.isCollapsed
    ? ""
    : selection.toString();
};

const notePressStart = (event: Event) => {
  if (event.currentTarget instanceof HTMLLabelElement) {
    selectionAtPress.set(
      event.currentTarget,
      selectionText(event.currentTarget),
    );
  }
};

/**
 * Words dragged over to select them are a selection, not a press: the click
 * that ends the drag lands on the label, which would forward it to its
 * button, so it is cancelled when the press itself changed the selection
 * into the run. A click on words already selected still presses; a key
 * press reaches the button itself and always acts, as does the click the
 * label forwards.
 */
const keepSelectionFromPressing = (event: Event) => {
  const label = event.currentTarget;
  if (
    !(label instanceof HTMLLabelElement) ||
    event.target === label.firstElementChild
  ) {
    return;
  }
  const selected = selectionText(label);
  const selection = label.ownerDocument.getSelection();
  if (
    selected !== "" &&
    selected !== selectionAtPress.get(label) &&
    selection?.containsNode(label, true) === true
  ) {
    event.preventDefault();
  }
};

/** Listens on the run's label, which stays no control of its own: it only
 *  withholds a forward its button would otherwise receive. */
const guardRunLabel = (label: HTMLLabelElement | null) => {
  if (label === null) {
    return undefined;
  }
  label.addEventListener("pointerdown", notePressStart);
  label.addEventListener("click", keepSelectionFromPressing);
  return () => {
    label.removeEventListener("pointerdown", notePressStart);
    label.removeEventListener("click", keepSelectionFromPressing);
  };
};

/**
 * A long run of prose that acts as one button: a citation or a
 * cross-reference in reader text. A <button> is an atomic box even at
 * `display: inline`, so its label cannot break across the paragraph's lines;
 * here the text sits in a native <label>, an inline box that wraps and copies
 * with the prose, and the label forwards a press anywhere on the run to the
 * <button> it holds, which takes its accessible name from the label. Use
 * `Button size="inline"` for a short action.
 */
const ButtonTextRun = ({
  children,
  className,
  variant = "link",
  ...props
}: ButtonTextRunProps) => (
  <label
    className={cn(
      BUTTON_TEXT_RUN_CLASS,
      BUTTON_TEXT_RUN_VARIANT_CLASS[variant],
      className,
    )}
    data-slot="button-text-run"
    ref={guardRunLabel}
  >
    {/* Pinned after the spread: a value typed wider than the props could
        still carry a box, a tooltip or an icon the run cannot show. */}
    <Button
      {...props}
      className={BUTTON_TEXT_RUN_TARGET_CLASS}
      enterSends={false}
      focusRing="outside"
      icon={undefined}
      loading={false}
      render={undefined}
      selected={false}
      shape="box"
      size={undefined}
      tooltip={undefined}
      variant={BUTTON_PLAIN_VARIANT}
    />
    {children}
  </label>
);

export type {
  ButtonFocusRing,
  ButtonPlainShape,
  ButtonProps,
  ButtonSize,
  ButtonVariant,
};
export {
  Button,
  ButtonTextRun,
  BUTTON_CONTENT,
  BUTTON_SIZE_CONTENT,
  buttonAccessibleDisabledClass,
  buttonVariants,
};
