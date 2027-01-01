import exportMonthlyInvoiceReport from "@/api/handlers/invoice-reports/monthly/export";
import getMonthlyInvoiceReport from "@/api/handlers/invoice-reports/monthly/get";
import { routes } from "@/api/http/route";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";
import { createStandardApiBudget } from "@/api/lib/rate-limit/standard-api";

export const invoiceReportsRoute = routes(
  {
    "/monthly": { GET: getMonthlyInvoiceReport },
    "/monthly/export": { POST: exportMonthlyInvoiceReport },
  },
  {
    prefix: "/v1/invoice-reports",
    deployment: { type: "flag", flag: "FEATURE_TIME_BILLING" },
    middleware: [createStandardApiBudget(), featureAccessGate("time-billing")],
  },
);
