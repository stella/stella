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
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves a negated group variant applies while enabled
const enabledGroupText = "group-not-disabled:text-foreground-disabled";
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves the important modifier keeps the attenuation visible to the rule
const importantSubtle = "!text-foreground-subtle";
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves the variable shorthand is the same colour
const shorthandSubtle = "text-(--foreground-subtle)";
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves an arbitrary var() is the same colour
const arbitraryDisabled = "text-[var(--foreground-disabled)]";
// oxlint-disable-next-line no-raw-foreground-opacity/no-raw-foreground-opacity -- fixture proves an opacity suffix only lowers the contrast further
const translucentSubtle = "text-foreground-subtle/80";

// expect-clean: no-raw-foreground-opacity/no-raw-foreground-opacity
const namedLiteral = "text-foreground-muted";
const namedTemplate = `placeholder:text-foreground-placeholder`;
const unrelatedOpacity = "bg-primary/50";
const subtleFill = "bg-foreground-subtle";
const disabledDay = "aria-disabled:text-foreground-disabled cursor-not-allowed";
const disabledCheckbox = "data-disabled:text-foreground-disabled";
const disabledRule = "border-foreground-disabled";
const bracketedDisabled = "group-data-[disabled]:text-foreground-disabled";

export {
  arbitraryDisabled,
  bracketedDisabled,
  disabledCheckbox,
  disabledDay,
  disabledLabel,
  disabledRule,
  enabledGroupText,
  importantSubtle,
  namedLiteral,
  namedTemplate,
  rawLiteral,
  rawTemplate,
  shorthandSubtle,
  subtleFill,
  subtleText,
  translucentSubtle,
  unrelatedOpacity,
};
