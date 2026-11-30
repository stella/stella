import type { ComputeNominalEndOptions } from "./nominal-end";

export type IsoDayOfWeek = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type DeadlineRuleSet = {
  readonly triggerDay: NonNullable<ComputeNominalEndOptions["triggerDay"]>;
  readonly dayCounting: "calendar" | "working";
  readonly monthEnd: NonNullable<ComputeNominalEndOptions["monthEnd"]>;
  readonly endAdjustment: "next-working-day" | "previous-working-day" | "none";
  readonly courtHolidays: "ignore" | "observe";
  readonly weekendDays: readonly IsoDayOfWeek[];
  readonly limits: {
    readonly maxCountingDays: number;
    readonly maxShiftDays: number;
  };
  readonly source: string;
};

const standardCalendarPeriodRule = {
  triggerDay: "exclude",
  dayCounting: "calendar",
  monthEnd: "constrain",
  endAdjustment: "next-working-day",
  courtHolidays: "ignore",
  weekendDays: [6, 7],
  limits: { maxCountingDays: 36_600, maxShiftDays: 31 },
} as const satisfies Omit<DeadlineRuleSet, "source">;

const fridaySaturdayCalendarPeriodRule = {
  ...standardCalendarPeriodRule,
  weekendDays: [5, 6],
} as const satisfies Omit<DeadlineRuleSet, "source">;

export const DEADLINE_RULES = {
  AT: {
    ...standardCalendarPeriodRule,
    source: "§§ 125–126 ZPO; §§ 32–33 AVG",
  },
  AU: {
    ...standardCalendarPeriodRule,
    source: "Acts Interpretation Act 1901 (Cth), ss. 2G, 36",
  },
  CA: {
    ...standardCalendarPeriodRule,
    source:
      "Interpretation Act (R.S.C., 1985, c. I-21), ss. 26–28; Federal Courts Rules, r. 6",
  },
  CH: {
    ...standardCalendarPeriodRule,
    source: "Art. 142 ZPO; Art. 77–78 OR",
  },
  CZ: {
    ...standardCalendarPeriodRule,
    source: "§ 57 zákona č. 99/1963 Sb.; § 40 zákona č. 500/2004 Sb.",
  },
  DE: {
    ...standardCalendarPeriodRule,
    source: "§§ 187, 188, 193 BGB; § 222 ZPO",
  },
  FR: {
    ...standardCalendarPeriodRule,
    source: "Art. 640–642 Code de procédure civile",
  },
  GB: {
    ...standardCalendarPeriodRule,
    source:
      "Limitation Act 1980; CPR r. 2.8(5) (calendar-day periods > 5 days)",
  },
  HU: {
    ...standardCalendarPeriodRule,
    source: "2016. évi CXXX. tv. (Pp.) § 146; 2016. évi CL. tv. (Ákr.) § 52",
  },
  IL: {
    ...fridaySaturdayCalendarPeriodRule,
    source:
      "Interpretation Law, 5741-1981, s. 10; Civil Procedure Regulations, 5779-2018, reg. 176",
  },
  IT: {
    ...standardCalendarPeriodRule,
    source: "Art. 155 c.p.c.; art. 2963 c.c.",
  },
  JP: {
    ...standardCalendarPeriodRule,
    source: "Civil Code (Minpō) Arts. 140–143; Code of Civil Procedure Art. 95",
  },
  NL: {
    ...standardCalendarPeriodRule,
    source: "Art. 1 Algemene termijnenwet",
  },
  PL: {
    ...standardCalendarPeriodRule,
    source: "Art. 111–115 k.c.; art. 165 § 1 k.p.c.; art. 57 k.p.a.",
  },
  SK: {
    ...standardCalendarPeriodRule,
    source: "§ 121 zákona č. 160/2015 Z. z.; § 27 zákona č. 71/1967 Zb.",
  },
  US: {
    ...standardCalendarPeriodRule,
    source: "Fed. R. Civ. P. 6(a)",
  },
} as const satisfies Record<string, DeadlineRuleSet>;

export type DeadlineJurisdiction = keyof typeof DEADLINE_RULES;
