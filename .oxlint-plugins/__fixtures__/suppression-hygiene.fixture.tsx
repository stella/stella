// Passive regression fixture for `suppression-hygiene/no-unwaivable-suppression`:
// a waiver of a rule in UNWAIVABLE_RULES is itself reported. The outer
// directive goes unused, and fails the fixture lint, if the rule regresses.
// The waiver under test is a block directive: the hit-count check keeps block
// directives in place, so the reported comment survives into its copy.

import { Button } from "@stll/ui/button";

// oxlint-disable-next-line suppression-hygiene/no-unwaivable-suppression -- fixture: a waiver of an unwaivable rule must be rejected
/* oxlint-disable no-nested-interactive/no-nested-interactive -- fixture: the waiver the rule rejects */
export const _waived = ({ name }: { name: string }) => (
  <Button>
    <a href="/matters">{name}</a>
  </Button>
);
/* oxlint-enable no-nested-interactive/no-nested-interactive */

// expect-clean: suppression-hygiene/no-unwaivable-suppression
export const _prose = "prose"; // Naming no-nested-interactive/no-nested-interactive in prose is not a directive.

export const _allowed = ({ name }: { name: string }) => <Button>{name}</Button>;
