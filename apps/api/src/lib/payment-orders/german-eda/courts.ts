/**
 * The central payment-order courts, by the postal address each publishes on
 * https://www.mahngerichte.de/mahngerichte/ (27 December 2026). The claimant's
 * seat decides which one is competent (§ 689 Abs. 2 and 3 ZPO).
 */
export const PAYMENT_ORDER_COURTS = {
  aschersleben: { postalCode: "39418", city: "Staßfurt" },
  bremen: { postalCode: "28195", city: "Bremen" },
  coburg: { postalCode: "96441", city: "Coburg" },
  euskirchen: { postalCode: "53878", city: "Euskirchen" },
  hagen: { postalCode: "58081", city: "Hagen" },
  hamburg: { postalCode: "22747", city: "Hamburg" },
  huenfeld: { postalCode: "36084", city: "Hünfeld" },
  mayen: { postalCode: "56723", city: "Mayen" },
  schleswig: { postalCode: "24821", city: "Schleswig" },
  stuttgart: { postalCode: "70154", city: "Stuttgart" },
  uelzen: { postalCode: "29525", city: "Uelzen" },
  wedding: { postalCode: "13343", city: "Berlin" },
} as const;

export type PaymentOrderCourt = keyof typeof PAYMENT_ORDER_COURTS;

/** Uelzen accepts only the participant numbers it issued itself (03…). */
export const UELZEN_NUMBER_PREFIX = "03";
