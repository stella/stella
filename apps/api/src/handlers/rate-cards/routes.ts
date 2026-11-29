import createRateCard from "@/api/handlers/rate-cards/create";
import deleteRateCard from "@/api/handlers/rate-cards/delete";
import createRateCardEntry from "@/api/handlers/rate-cards/entries/create";
import deleteRateCardEntry from "@/api/handlers/rate-cards/entries/delete";
import readRateCardEntries from "@/api/handlers/rate-cards/entries/list";
import updateRateCardEntry from "@/api/handlers/rate-cards/entries/update";
import readRateCards from "@/api/handlers/rate-cards/list";
import updateRateCard from "@/api/handlers/rate-cards/update";
import { routes } from "@/api/http/route";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";

export const rateCardsRoute = routes(
  {
    "/": {
      GET: readRateCards,
      PUT: createRateCard,
      PATCH: updateRateCard,
      DELETE: deleteRateCard,
    },
    "/:rateTableId/entries": {
      GET: readRateCardEntries,
      PUT: createRateCardEntry,
      PATCH: updateRateCardEntry,
      DELETE: deleteRateCardEntry,
    },
  },
  {
    prefix: "/rate-cards",
    deployment: { type: "flag", flag: "FEATURE_TIME_BILLING" },
    middleware: [featureAccessGate("time-billing")],
  },
);
