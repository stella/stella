# @stll/deadlines

Explainable global statutory deadline calculations, built on `Temporal` from
`@stll/time`, with national and subnational public holiday coverage across
247 countries and 651 subdivisions.

## Public calculation

```ts
import { computeDeadline, DEADLINE_UNIT } from "@stll/deadlines";
import { Temporal } from "@stll/time";

const result = computeDeadline({
  jurisdiction: "DE",
  subdivision: "BY",
  trigger: Temporal.PlainDate.from("2026-01-05"),
  period: { amount: 1, unit: DEADLINE_UNIT.DAY },
});

if (result.isOk()) {
  result.value.nominalEnd.toString(); // "2026-01-06" (Epiphany in Bavaria)
  result.value.end.toString(); // "2026-01-07"
  result.value.shifts.map(({ date, reason }) => ({
    date: date.toString(),
    reason,
  })); // 6 January public holiday
  result.value.rule; // jurisdiction, subdivision, and statutory provision
} else {
  result.error.reason;
}
```

`computeDeadline` returns a `Result` containing `end`, `nominalEnd`, `shifts`,
and `rule`. Each shift records the **non-working date skipped**, starting at
`nominalEnd` and ending before `end`; the final working date is not a shift.
If a public holiday is also a weekend, the explanation records the holiday.
Unshifted deadlines have identical end dates and an empty shift list.

The calculation reads no clock, environment, database, or network state and
does not mutate the input date.

## Rules and legal sources

The owning `src/rules.ts` registry contains data-only `DeadlineRuleSet` values.
`createDeadlineCalculator({ rules, calendar })` binds any typed registry and
calendar to the same engine. Its jurisdiction input and result are inferred
from the registry keys; callers can pair custom rules with
`createHolidayCalendar()` for any of the 247 countries and 651 subdivisions in
the global snapshot.

`computeDeadline` binds `DEADLINE_RULES` (16 built-in statutory rule sets) and
the global holiday adapter:

| Jurisdiction | Weekends           | Legal source                                                                           |
| ------------ | ------------------ | -------------------------------------------------------------------------------------- |
| `AT`         | Sat–Sun (`[6, 7]`) | §§ 125–126 ZPO; §§ 32–33 AVG                                                           |
| `AU`         | Sat–Sun (`[6, 7]`) | Acts Interpretation Act 1901 (Cth), ss. 2G, 36                                         |
| `CA`         | Sat–Sun (`[6, 7]`) | Interpretation Act (R.S.C., 1985, c. I-21), ss. 26–28; Federal Courts Rules, r. 6      |
| `CH`         | Sat–Sun (`[6, 7]`) | Art. 142 ZPO; Art. 77–78 OR                                                            |
| `CZ`         | Sat–Sun (`[6, 7]`) | § 57 zákona č. 99/1963 Sb.; § 40 zákona č. 500/2004 Sb.                                |
| `DE`         | Sat–Sun (`[6, 7]`) | §§ 187, 188, 193 BGB; § 222 ZPO                                                        |
| `FR`         | Sat–Sun (`[6, 7]`) | Art. 640–642 Code de procédure civile                                                  |
| `GB`         | Sat–Sun (`[6, 7]`) | CPR r. 2.8(5); Limitation Act 1980                                                     |
| `HU`         | Sat–Sun (`[6, 7]`) | 2016. évi CXXX. tv. (Pp.) § 146; 2016. évi CL. tv. (Ákr.) § 52                         |
| `IL`         | Fri–Sat (`[5, 6]`) | Interpretation Law, 5741-1981, s. 10; Civil Procedure Regulations, 5779-2018, reg. 176 |
| `IT`         | Sat–Sun (`[6, 7]`) | Art. 155 c.p.c.; art. 2963 c.c.                                                        |
| `JP`         | Sat–Sun (`[6, 7]`) | Civil Code (Minpō) Arts. 140–143; Code of Civil Procedure Art. 95                      |
| `NL`         | Sat–Sun (`[6, 7]`) | Art. 1 Algemene termijnenwet                                                           |
| `PL`         | Sat–Sun (`[6, 7]`) | Art. 111–115 k.c.; art. 165 § 1 k.p.c.; art. 57 k.p.a.                                 |
| `SK`         | Sat–Sun (`[6, 7]`) | § 121 zákona č. 160/2015 Z. z.; § 27 zákona č. 71/1967 Zb.                             |
| `US`         | Sat–Sun (`[6, 7]`) | Fed. R. Civ. P. 6(a)                                                                   |

| Field           | Supported choices and effect                                                                                                                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `triggerDay`    | `exclude` or `include`. An inclusive calendar period ends one calendar day before its exclusive end; for months/years, this happens after the month-end policy. For working-day periods, the trigger counts only if it is a working day. |
| `dayCounting`   | `calendar` or `working` for **day periods**. Weeks, months and years retain calendar arithmetic and corresponding-day semantics.                                                                                                         |
| `monthEnd`      | `constrain` uses the last available day; `reject` returns `missing_target_day`.                                                                                                                                                          |
| `endAdjustment` | `next-working-day`, `previous-working-day` or `none`. `none` can deliberately return a non-working end.                                                                                                                                  |
| `courtHolidays` | `ignore` or `observe`. Observed closures affect working-day counting and final adjustment.                                                                                                                                               |
| `weekendDays`   | ISO weekday numbers 1–7; not restricted to Saturday/Sunday.                                                                                                                                                                              |
| `limits`        | `maxCountingDays` bounds dates inspected when counting working days; `maxShiftDays` bounds final adjustment. These are technical limits, not statutory period lengths.                                                                   |
| `source`        | Nonempty description of the legal provision applied.                                                                                                                                                                                     |

## Holiday calendar and coverage

The built-in calendar reads a committed global table,
`src/holidays.generated.ts`. Only `src/holiday-calendar.ts` imports it; nothing
is parsed at module import, and each country-year is decoded lazily on first
lookup.

Two coverage tiers are tracked explicitly via `getHolidayCoverageTier(jurisdiction, year)`:

- **`verified`**: checked day-by-day against an independent statutory oracle in
  `src/holiday-calendar.test.ts`, bounded by `VERIFIED_HOLIDAY_COVERAGE`
  (`AT` 2020–2030, `CZ` 2016–2027, `DE` 2020–2030, `SK` 2019–2027; exported years 2028–2030 for `CZ` and `SK` are in the `upstream` tier). The `DE` oracle covers the national set, the holidays every Land observes; Land-specific days stay `upstream`.
- **`upstream`**: exported from the pinned `vacanza/holidays` snapshot without
  a local statutory oracle (247 countries and 651 subnational subdivisions,
  default window 2020–2030, trimmed per country to non-empty years).

Passing an unknown `subdivision` returns `unsupported_subdivision` and never
silently falls back to the national calendar. A covered national year missing from the table returns `calendar_failure`,
never an empty year. For a recognized subdivision, a year without a delta
record means there are no regional differences and the national holidays apply.

### Provenance and refresh

The generated table is derived from a pinned export of
[`vacanza/holidays`](https://github.com/vacanza/holidays) (version in `data/holidays/provenance.json`,
MIT license) using `categories=("public",)` and `language="en_US"`:

- `packages/deadlines/scripts/export-holidays.py` (PEP 723 metadata + hashed
  `export-holidays.py.lock`) writes `data/holidays/holidays.tsv` and
  `data/holidays/provenance.json` (version, coverage counts, year ranges, and
  SHA-256). The package license is kept verbatim in `data/holidays/LICENSE`.
- `scripts/generate-holidays.ts` verifies the snapshot SHA-256 and structural
  invariants and writes `src/holidays.generated.ts`. CI runs `--check`.

Every Tuesday at 06:41 UTC, the upstream pin workflow checks PyPI for releases
at least five days old. When the pin advances, it updates the script lock,
exports the data, regenerates the TypeScript table and runs the deadlines tests.
The workflow proposes the changes in a pull request. To reproduce the export
from the repository root:

```sh
uv run --locked --no-build --script packages/deadlines/scripts/export-holidays.py
bun scripts/generate-holidays.ts --write
bun --filter @stll/deadlines test
```

The public `HolidayCalendar` contract can replace the provider through the
optional `calendar` input. Implementations return `Result<PublicHoliday | null,
DeadlineError>` from `getPublicHoliday({ jurisdiction, subdivision, date })`:
`null` means a verified non-holiday; unsupported dates, unsupported
subdivisions, and provider failures must return an error.

`courtHolidays` is a capability discriminator: `{ type: "unsupported" }` or
`{ type: "available", getHoliday }`. The built-in adapter declares court
calendars unsupported. Selecting `observe` with an unsupported calendar returns
`unsupported_calendar_capability`.

## Errors

Nominal input failures return `NominalDeadlineError`. The public calculation
additionally returns `DeadlineError` with one of:
`unsupported_jurisdiction`, `unsupported_subdivision`, `unsupported_date`,
`calendar_failure`, `adjustment_limit`, `counting_limit`, `invalid_rule`, or
`unsupported_calendar_capability`. Month-end rejection returns
`NominalDeadlineError` with `missing_target_day`.

## Development

Run from the repository root:

```sh
bun --filter @stll/deadlines test
bun --filter @stll/deadlines test:property
bun --filter @stll/deadlines typecheck
bun --filter @stll/deadlines lint
```
