// Passive regression fixture for `dotted-detail-owner/dotted-detail-owner`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

// --- Flagged: a dotted underline drawn by hand ---
export const _a = () => (
  // oxlint-disable-next-line dotted-detail-owner/dotted-detail-owner -- fixture proves the class is rejected on an element
  <span className="underline decoration-dotted underline-offset-2">Older</span>
);
export const _b = () => (
  // oxlint-disable-next-line dotted-detail-owner/dotted-detail-owner -- fixture proves the inline style is rejected
  <span style={{ textDecorationStyle: "dotted" }}>Older</span>
);

// --- Allowed ---
export const _ok1 = () => (
  // expect-clean: dotted-detail-owner/dotted-detail-owner
  <a className="underline underline-offset-2" href="#source">
    Source
  </a>
);
// Allowed: a dotted border is a line, not an underline.
export const _ok2 = () => <hr className="border-b border-dotted" />;
