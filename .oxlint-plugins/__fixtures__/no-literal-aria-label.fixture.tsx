// Passive regression fixture for
// `no-literal-aria-label/no-literal-aria-label`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

// --- Flagged: announced text written into the primitive ---
export const LiteralClose = () => (
  // oxlint-disable-next-line no-literal-aria-label/no-literal-aria-label
  <button aria-label="Close" type="button" />
);

export const BranchLiteral = ({ open }: { open: boolean }) => (
  // oxlint-disable-next-line no-literal-aria-label/no-literal-aria-label
  <button aria-label={open ? "Collapse" : "Expand"} type="button" />
);

export const LiteralValueText = ({ value }: { value: number }) => (
  <div
    aria-valuenow={value}
    // oxlint-disable-next-line no-literal-aria-label/no-literal-aria-label
    aria-valuetext={`Saturation ${value}%`}
    role="slider"
    tabIndex={0}
  />
);

export const literalProps = {
  // oxlint-disable-next-line no-literal-aria-label/no-literal-aria-label
  "aria-label": "Remove",
};

// --- Allowed: text from the consumer's props ---
// expect-clean: no-literal-aria-label/no-literal-aria-label
export const PropLabel = ({ label }: { label: string }) => (
  <button aria-label={label} type="button" />
);

export const ComposedLabel = ({
  label,
  reason,
}: {
  label: string;
  reason: string;
}) => <button aria-label={`${label}: ${reason}`} type="button" />;

export const forwardedProps = ({ label }: { label: string }) => ({
  "aria-label": label,
});
