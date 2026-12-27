/** Export exactly the rows on screen. Text such as matter names remains
 * text when the sheet opens, even if it starts with a formula marker. */
const cell = (value: string) => {
  const text = /^[\s\p{Cf}]*[=+@\-＝＋＠－]/u.test(value) ? `'${value}` : value;
  return `"${text.replaceAll('"', '""')}"`;
};

export const activityCsv = (rows: readonly (readonly string[])[]) =>
  `\uFEFF${rows.map((row) => row.map(cell).join(",")).join("\r\n")}\r\n`;
