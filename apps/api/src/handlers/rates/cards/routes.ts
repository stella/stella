import createRateCard from "@/api/handlers/rates/cards/create";
import deleteRateCard from "@/api/handlers/rates/cards/delete";
import createRateCardEntry from "@/api/handlers/rates/cards/entries/create";
import deleteRateCardEntry from "@/api/handlers/rates/cards/entries/delete";
import readRateCardEntries from "@/api/handlers/rates/cards/entries/list";
import updateRateCardEntry from "@/api/handlers/rates/cards/entries/update";
import readRateCards from "@/api/handlers/rates/cards/list";
import updateRateCard from "@/api/handlers/rates/cards/update";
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
