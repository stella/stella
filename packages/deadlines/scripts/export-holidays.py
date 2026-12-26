# /// script
# requires-python = ">=3.12"
# dependencies = ["holidays==0.111"]
# ///
"""Exports global public holidays (national and subnational) from vacanza/holidays.

A refresh tool outside the required checks; the weekly upstream pin refresh
(`.github/workflows/refresh-upstream-pins.yml`) runs it when the pin moves.
By hand, from the repository root:

    uv run --locked --script packages/deadlines/scripts/export-holidays.py

It writes `data/holidays/holidays.tsv` and `data/holidays/provenance.json`
next to the package. `scripts/generate-holidays.ts` turns the snapshot into the
committed TypeScript table and verifies its hash. The `holidays` package is
MIT-licensed; see `data/holidays/LICENSE`.
"""

import hashlib
import json
from datetime import date
from importlib.metadata import version
from pathlib import Path

from holidays import country_holidays, list_supported_countries

# Default export window for all countries supported by vacanza/holidays.
# Countries with extended statutory-oracle verification override their start year.
DEFAULT_YEAR_RANGE = (2020, 2030)
YEAR_RANGE_OVERRIDES: dict[str, tuple[int, int]] = {
    "CZ": (2016, 2030),
    "SK": (2019, 2030),
}
CATEGORIES = ("public",)
LANGUAGE = "en_US"
SNAPSHOT_FILE = "holidays.tsv"
HEADER = "kind\tjurisdiction\tsubdivision\tyear\tdate\tnames"

DATA_DIR = Path(__file__).resolve().parent.parent / "data" / "holidays"


def _validate_field(value: str) -> None:
    if any(separator in value for separator in ("\t", "|", "\n", "\r")):
        message = f"Invalid holiday table field {value!r}"
        raise ValueError(message)


def _export_calendar_year(
    jurisdiction: str,
    year: int,
    subdivision: str | None = None,
) -> dict[str, list[str]]:
    calendar = country_holidays(
        jurisdiction,
        subdiv=subdivision,
        years=year,
        language=LANGUAGE,
        categories=CATEGORIES,
    )
    days: dict[str, list[str]] = {}
    for day in sorted(calendar.keys()):
        if not isinstance(day, date) or day.year != year:
            message = f"Unexpected date for {jurisdiction} {year}: {day!r}"
            raise ValueError(message)
        # get_list keeps two holidays on one date as separate entries.
        names = sorted(calendar.get_list(day))
        for name in names:
            _validate_field(name)
            if "; " in name:
                message = f"Unsplit holiday name {name!r}"
                raise ValueError(message)
        days[day.isoformat()] = names
    return days


PRINT_WIDTH = 80


def _render(value: object, indent: int, prefix: int, suffix: int) -> str:
    """Render sorted JSON laid out the way `bun fmt` lays it out.

    Objects are always expanded. An array stays on one line when the whole
    line (`prefix` characters before it, `suffix` after it) fits the print
    width and is expanded otherwise. Formatter-stable output keeps provenance
    clean after `bun fmt`.

    Returns:
        The formatted JSON fragment.

    """
    pad = "  " * (indent + 1)
    if isinstance(value, dict):
        keys = sorted(value)
        lines = []
        for i, key in enumerate(keys):
            head = f"{pad}{json.dumps(key, ensure_ascii=False)}: "
            comma = 1 if i < len(keys) - 1 else 0
            body = _render(value[key], indent + 1, len(head), comma)
            lines.append(head + body)
        return "{\n" + ",\n".join(lines) + "\n" + "  " * indent + "}"
    if isinstance(value, list):
        items = [json.dumps(item, ensure_ascii=False) for item in value]
        inline = "[" + ", ".join(items) + "]"
        if prefix + len(inline) + suffix <= PRINT_WIDTH:
            return inline
        rows = ",\n".join(f"{pad}{item}" for item in items)
        return "[\n" + rows + "\n" + "  " * indent + "]"
    return json.dumps(value, ensure_ascii=False)


def _dump(value: object) -> str:
    return _render(value, 0, 0, 0) + "\n"


def _append_subdivision(
    rows: list[str],
    jurisdiction: str,
    subdivision: str,
    national_by_year: dict[int, dict[str, list[str]]],
    years: range,
) -> None:
    start = len(rows)
    for year in years:
        national_days = national_by_year[year]
        subdiv_days = _export_calendar_year(jurisdiction, year, subdivision)
        for iso_date, names in subdiv_days.items():
            if national_days.get(iso_date) != names:
                rows.append(
                    f"S+\t{jurisdiction}\t{subdivision}\t{year}\t{iso_date}\t{'|'.join(names)}"
                )
        rows.extend(
            f"S-\t{jurisdiction}\t{subdivision}\t{year}\t{iso_date}\t"
            for iso_date in national_days
            if iso_date not in subdiv_days
        )
    if len(rows) == start:
        rows.append(f"S=\t{jurisdiction}\t{subdivision}\t\t\t")


def main() -> None:
    """Write the holiday table and its provenance.

    Raises:
        ValueError: If a year inside the coverage window has no holidays.

    """
    supported = list_supported_countries(include_aliases=False)
    rows: list[str] = [HEADER]
    exported_years: dict[str, dict[str, int]] = {}
    subdivision_count = 0

    for jurisdiction, subdivisions in sorted(supported.items()):
        requested_first, requested_last = YEAR_RANGE_OVERRIDES.get(
            jurisdiction,
            DEFAULT_YEAR_RANGE,
        )
        national_by_year = {
            year: _export_calendar_year(jurisdiction, year)
            for year in range(requested_first, requested_last + 1)
        }
        non_empty_years = [year for year, days in national_by_year.items() if days]
        if not non_empty_years:
            continue

        first_year = min(non_empty_years)
        last_year = max(non_empty_years)
        exported_years[jurisdiction] = {
            "firstYear": first_year,
            "lastYear": last_year,
        }

        for year in range(first_year, last_year + 1):
            days = national_by_year[year]
            if not days:
                message = f"Interior empty year {jurisdiction} {year}"
                raise ValueError(message)
            for iso_date, names in days.items():
                rows.append(
                    f"N\t{jurisdiction}\t\t{year}\t{iso_date}\t{'|'.join(names)}"
                )

        for subdivision in sorted(subdivisions):
            _validate_field(subdivision)
            subdivision_count += 1
            _append_subdivision(
                rows,
                jurisdiction,
                subdivision,
                national_by_year,
                range(first_year, last_year + 1),
            )

    snapshot_tsv = "\n".join(rows) + "\n"
    provenance = {
        "exporter": "packages/deadlines/scripts/export-holidays.py",
        "holidays": {
            "package": "holidays",
            "version": version("holidays"),
            "repository": "https://github.com/vacanza/holidays",
            "license": "MIT",
        },
        "settings": {
            "categories": list(CATEGORIES),
            "countriesCount": len(exported_years),
            "language": LANGUAGE,
            "subdivisionsCount": subdivision_count,
            "years": exported_years,
        },
        "snapshot": {
            "file": SNAPSHOT_FILE,
            "sha256": hashlib.sha256(snapshot_tsv.encode("utf-8")).hexdigest(),
        },
    }
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    (DATA_DIR / SNAPSHOT_FILE).write_text(snapshot_tsv, encoding="utf-8")
    (DATA_DIR / "provenance.json").write_text(_dump(provenance), encoding="utf-8")


if __name__ == "__main__":
    main()
