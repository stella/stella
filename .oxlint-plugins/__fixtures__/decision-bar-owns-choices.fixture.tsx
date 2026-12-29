// expect-error-fixture
export const fixture = String.raw`
import { Button } from "@stll/ui/button";
import { DialogFooter } from "@stll/ui/dialog";
import { DecisionBar } from "@stll/ui/decision-bar";
// expect-error: decision-bar-owns-choices/decision-bar-owns-choices
const ungrouped = <DialogFooter><Button>Cancel</Button><Button>Save</Button></DialogFooter>;
// expect-clean: decision-bar-owns-choices/decision-bar-owns-choices
const grouped = <DialogFooter><DecisionBar footer cancel={<Button>Cancel</Button>} main={<Button>Save</Button>} /></DialogFooter>;
`;
