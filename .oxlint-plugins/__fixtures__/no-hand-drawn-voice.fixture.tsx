// Passive regression fixture for `no-hand-drawn-voice/no-hand-drawn-voice`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

const DotScope = () => <canvas />;

// --- Flagged: a second drawing of a voice ---
export const _a = () => (
  // oxlint-disable-next-line no-hand-drawn-voice/no-hand-drawn-voice
  <span className="setup-wave h-2" />
);
// oxlint-disable-next-line no-hand-drawn-voice/no-hand-drawn-voice
export const VoiceBars = () => <div />;
export const _b = () => (
  // oxlint-disable-next-line no-hand-drawn-voice/no-hand-drawn-voice
  <div aria-label="Level" aria-valuenow={0} role="meter">
    <div />
  </div>
);

// --- Allowed: the shared dots, alone or as what a meter shows ---
// expect-clean: no-hand-drawn-voice/no-hand-drawn-voice
export const _c = () => <DotScope />;
export const _d = () => (
  // expect-clean: no-hand-drawn-voice/no-hand-drawn-voice
  <div aria-label="Level" aria-valuenow={0} role="meter">
    <DotScope />
  </div>
);
