import archiveNumberSeries from "@/api/handlers/number-series/archive";
import createNumberSeries from "@/api/handlers/number-series/create";
import updateNumberSeriesDefault from "@/api/handlers/number-series/default/update";
import previewNumberSeriesDraft from "@/api/handlers/number-series/draft/preview";
import getNumberSeries from "@/api/handlers/number-series/get";
import listNumberSeries from "@/api/handlers/number-series/list";
import previewNumberSeries from "@/api/handlers/number-series/preview";
import updateNumberSeries from "@/api/handlers/number-series/update";
import { routes } from "@/api/http/route";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";

export const numberSeriesRoute = routes(
  {
    "/": { GET: listNumberSeries, POST: createNumberSeries },
    "/preview": { GET: previewNumberSeriesDraft },
    "/:numberSeriesId": { GET: getNumberSeries, PATCH: updateNumberSeries },
    "/:numberSeriesId/preview": { GET: previewNumberSeries },
    "/:numberSeriesId/default": { POST: updateNumberSeriesDefault },
    "/:numberSeriesId/archive": { POST: archiveNumberSeries },
  },
  {
    prefix: "/number-series",
    deployment: { type: "flag", flag: "FEATURE_TIME_BILLING" },
    middleware: [featureAccessGate("time-billing")],
  },
);
