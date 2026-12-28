# @stll/spreadsheet

Write tables as XLSX workbooks and CSV files, and read XLSX and CSV.

## What lives here

- `./table`: `SpreadsheetTable`, one table of typed cells, and `tableToCsv`.
- `./xlsx`: `tableToXlsx`, the same table as a workbook with one worksheet: a
  frozen, filterable header, columns sized to their text, and optional links,
  fills, notes and totals row.
- `./read-xlsx`: `readXlsxRows` reads the first visible worksheet with its
  physical row numbers and column positions. Values are stored text or raw
  cell tokens, without number formatting. It rejects formulas, errors and
  ambiguous cell locations instead of guessing at their values.
- `./limits`: what one worksheet holds. `tableToXlsx` returns an
  `XlsxRefusedError` for anything past it and never cuts. A caller that prefers
  to shorten text does so first and says so in the cell.
- `./csv`: `escapeCSV`, which guards every cell against formula evaluation, and
  the CSV reader.
- `./import-rows`: `alignImportRows` puts a complete validation or import receipt
  in input order. It returns `null` for repeated, missing or unexpected positions.
- `./xml-text`: the escaping an XML part of a document needs.

A number format belongs to a cell, because one column can hold amounts in
several currencies. For one format per column, give its cells the same code.

## What does not

The mapping from an application's records to cells, its row caps and its
wording. Dates arrive as `YYYY-MM-DD`: choosing the time zone of an instant is
the caller's decision.

## License

Apache-2.0
