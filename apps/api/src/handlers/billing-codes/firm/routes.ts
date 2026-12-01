import createFirmBillingCode from "@/api/handlers/billing-codes/firm/create";
import deleteFirmBillingCode from "@/api/handlers/billing-codes/firm/delete";
import readFirmBillingCodes from "@/api/handlers/billing-codes/firm/list";
import updateFirmBillingCode from "@/api/handlers/billing-codes/firm/update";
import { routes } from "@/api/http/route";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";

export const firmBillingCodesRoute = routes(
  {
    "/": {
      GET: readFirmBillingCodes,
      PUT: createFirmBillingCode,
      PATCH: updateFirmBillingCode,
      DELETE: deleteFirmBillingCode,
    },
  },
  {
    prefix: "/firm-billing-codes",
    deployment: { type: "flag", flag: "FEATURE_TIME_BILLING" },
    middleware: [featureAccessGate("time-billing")],
  },
);
