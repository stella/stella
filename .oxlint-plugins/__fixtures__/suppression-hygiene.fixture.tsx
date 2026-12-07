// Passive regression fixture for `suppression-hygiene/no-unwaivable-suppression`:
// a waiver of a rule in UNWAIVABLE_RULES is itself reported. The outer
// directive goes unused, and fails the fixture lint, if the rule regresses.

import { Button } from "@stll/ui/button";

export const _waived = ({ name }: { name: string }) => (
  <Button>
    {/* oxlint-disable-next-line suppression-hygiene/no-unwaivable-suppression -- fixture: a waiver of an unwaivable rule must be rejected */}
    {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive -- fixture: the waiver the rule rejects */}
    <a href="/matters">{name}</a>
  </Button>
);

export const _allowed = ({ name }: { name: string }) => (
  <>
    {/* expect-clean: suppression-hygiene/no-unwaivable-suppression */}
    {/* Prose naming no-nested-interactive/no-nested-interactive is not a directive. */}
    <Button>{name}</Button>
  </>
);
