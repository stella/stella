import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 128,
  reason:
    "One court's calendar level: a year's months or a month's days from one range read each, under the source policy. A bounded level reads at most 92 pages on the request work fixture (a month's days); the years level and a year a withheld source fills walk rejected rows and are listed in the request work allowances instead of widening this number.",
} as const satisfies ReadBudget;
