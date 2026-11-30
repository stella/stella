# /// script
# requires-python = ">=3.12"
# dependencies = ["holidays==0.109"]
# ///
"""Exports public holidays for the supported deadline jurisdictions.

A manual refresh tool, never run in CI. From the repository root:

    uv run --script packages/deadlines/scripts/export-holidays.py

It writes `data/holidays/holidays.json` and `data/holidays/provenance.json`
next to the package. `scripts/generate-holidays.ts` turns the snapshot into the
committed TypeScript table and verifies its hash. The `holidays` package is
MIT-licensed; see `data/holidays/LICENSE`.
"""

import hashlib
import json
from datetime import date
from importlib.metadata import version
from pathlib import Path

from holidays import country_holidays

# Year ranges are export ranges. The runtime verification bounds are the
# separate HOLIDAY_COVERAGE constant in src/holiday-calendar.ts.
YEARS = {
    "CZ": (2016, 2027),
    "SK": (2019, 2027),
}
CATEGORIES = ("public",)
LANGUAGE = "en_US"

DATA_DIR = Path(__file__).resolve().parent.parent / "data" / "holidays"


def export_year(jurisdiction: str, year: int) -> dict[str, list[str]]:
    calendar = country_holidays(
        jurisdiction,
        years=year,
        language=LANGUAGE,
        categories=CATEGORIES,
    )
    days: dict[str, list[str]] = {}
    for day in sorted(calendar.keys()):
        assert isinstance(day, date) and day.year == year, day
        # get_list keeps two holidays on one date as separate entries.
        days[day.isoformat()] = sorted(calendar.get_list(day))
    return days


PRINT_WIDTH = 80


def render(value: object, indent: int, prefix: int, suffix: int) -> str:
    """Renders sorted JSON laid out the way `bun fmt` lays it out.

    Objects are always expanded. An array stays on one line when the whole
    line (`prefix` characters before it, `suffix` after it) fits the print
    width and is expanded otherwise. Formatter-stable output keeps the
    snapshot hash valid after `bun fmt`.
    """
    pad = "  " * (indent + 1)
    if isinstance(value, dict):
        keys = sorted(value)
        lines = []
        for i, key in enumerate(keys):
            head = f"{pad}{json.dumps(key, ensure_ascii=False)}: "
            comma = 1 if i < len(keys) - 1 else 0
            body = render(value[key], indent + 1, len(head), comma)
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


def dump(value: object) -> str:
    return render(value, 0, 0, 0) + "\n"


def main() -> None:
    snapshot = {
        jurisdiction: {
            str(year): export_year(jurisdiction, year)
            for year in range(first, last + 1)
        }
        for jurisdiction, (first, last) in sorted(YEARS.items())
    }
    holidays_json = dump(snapshot)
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
            "language": LANGUAGE,
            "years": {
                jurisdiction: {"firstYear": first, "lastYear": last}
                for jurisdiction, (first, last) in sorted(YEARS.items())
            },
        },
        "snapshot": {
            "file": "holidays.json",
            "sha256": hashlib.sha256(holidays_json.encode("utf-8")).hexdigest(),
        },
    }
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    (DATA_DIR / "holidays.json").write_text(holidays_json, encoding="utf-8")
    (DATA_DIR / "provenance.json").write_text(dump(provenance), encoding="utf-8")


if __name__ == "__main__":
    main()
