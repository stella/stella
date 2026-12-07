// Passive regression fixture for
// `no-raw-foreground-opacity/no-raw-foreground-opacity`.

// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves literal foreground opacity utilities are rejected
const rawLiteral = "hover:text-foreground/80";
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves template elements receive the same token guard
const rawTemplate = `placeholder:text-muted-foreground/64`;
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves the 50% attenuation never colours text
const subtleText = "text-foreground-subtle text-xs";
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves a details-grid label cannot take the disabled attenuation
const disabledLabel = "text-foreground-disabled min-w-0 font-medium tracking-wide wrap-anywhere uppercase";

// expect-clean: no-raw-foreground-opacity/no-raw-foreground-opacity
const namedLiteral = "text-foreground-muted";
const namedTemplate = `placeholder:text-foreground-placeholder`;
const unrelatedOpacity = "bg-primary/50";
const subtleFill = "bg-foreground-subtle";
const disabledDay = "aria-disabled:text-foreground-disabled cursor-not-allowed";
const disabledCheckbox = "data-disabled:text-foreground-disabled";
const disabledRule = "border-foreground-disabled";

export {
  disabledCheckbox,
  disabledDay,
  disabledLabel,
  disabledRule,
  namedLiteral,
  namedTemplate,
  rawLiteral,
  rawTemplate,
  subtleFill,
  subtleText,
  unrelatedOpacity,
};
