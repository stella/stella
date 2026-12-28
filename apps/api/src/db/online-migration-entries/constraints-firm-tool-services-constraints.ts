import { FIRM_TOOL_SERVICES_CONSTRAINTS } from "../firm-tool-services-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-firm-tool-services-constraints",
  introducedBy: "20261228125837_firm_tool_services",
  lifecycle: "pending",
  type: "constraints",
  values: [...FIRM_TOOL_SERVICES_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
