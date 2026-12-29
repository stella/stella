import { FIRM_TOOL_SERVICES_CONSTRAINT_VALIDATIONS } from "../firm-tool-services-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-firm-tool-services-constraint-validation",
  introducedBy: "20261229023303_firm_tool_services",
  lifecycle: "pending",
  type: "repairs",
  values: [...FIRM_TOOL_SERVICES_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
