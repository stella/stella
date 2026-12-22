/**
 * Error code of a report the API refuses to read because its rows exceed the
 * bound; input validation answers with the same status, so clients tell the
 * two apart by this code.
 */
export const TIME_ENTRY_REPORT_TOO_LARGE_CODE = "time_report_too_large";
