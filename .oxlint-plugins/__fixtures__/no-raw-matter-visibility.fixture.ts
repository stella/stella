// expect-error-fixture
export const source = String.raw`
import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { effectiveMatterVisibility } from "@/api/lib/workspaces/matter-visibility";

// expect-error: no-raw-matter-visibility/no-raw-matter-visibility
const assigned = matter.visibility === "assigned_only";
// expect-error: no-raw-matter-visibility/no-raw-matter-visibility
const organization = "organization" !== matter["visibility"];
// expect-error: no-raw-matter-visibility/no-raw-matter-visibility
const all = matter.visibility === MATTER_VISIBILITY.allMembers;
// expect-clean: no-raw-matter-visibility/no-raw-matter-visibility
const allowed = effectiveMatterVisibility(matter) === "admins_and_assigned";
// expect-clean: no-raw-matter-visibility/no-raw-matter-visibility
const personal = annotation.visibility === "private";
`;
