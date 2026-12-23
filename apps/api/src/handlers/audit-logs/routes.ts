import exportAuditLogs from "@/api/handlers/audit-logs/export";
import countAuditLogs from "@/api/handlers/audit-logs/export-count";
import readAuditLogs from "@/api/handlers/audit-logs/list";
import { routes } from "@/api/http/route";

export const auditLogsRoute = routes(
  {
    "/": { GET: readAuditLogs },
    "/export": { GET: exportAuditLogs },
    "/export/count": { GET: countAuditLogs },
  },
  { prefix: "/audit-logs" },
);
