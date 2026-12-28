import { createFileRoute } from "@tanstack/react-router";

import {
  optionalUuidSearchSchema,
  routeSearchSchema,
} from "@/route-search-params";
import { routePresentationWithSearchOrigin } from "@/routes/-route-presentation";
import { CompanyFormatPage } from "@/routes/knowledge/-member/company-format.page";
import { CompanyFormatPending } from "@/routes/knowledge/-member/company-format.pending";

export const Route = createFileRoute(
  "/knowledge/company-formats/$registry/$companyId",
)({
  validateSearch: routeSearchSchema({
    /** The contact whose page the record was opened from. */
    contact: optionalUuidSearchSchema,
  }),
  staticData: {
    presentation: routePresentationWithSearchOrigin(
      { type: "knowledge-detail", detail: "company" },
      { origin: "contact", param: "contact" },
    ),
  },
  component: CompanyFormatPage,
  pendingComponent: CompanyFormatPending,
});
