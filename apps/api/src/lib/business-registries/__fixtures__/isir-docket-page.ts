/**
 * Renders a proceeding's public page in the insolvency register's own markup:
 * the same elements, classes, casing, padding and line breaks inside a cell.
 * Every file number, document id and creditor is a placeholder.
 */

type PageFiling = {
  /** The row's number as printed, without its section: "12" or "C3 - 2". */
  number: string;
  date: string;
  time: string;
  titles: readonly string[];
  documentId?: string | undefined;
  attachmentId?: string | undefined;
  finalOn?: readonly string[] | undefined;
  /** Printed in section C only, on a dispute's first row. */
  dispute?: string | undefined;
  appeal?: string | undefined;
  /** A row the register has since replaced; it prints no document. */
  isReplaced?: boolean | undefined;
};

type PageSection = "A" | "B" | "C" | "D" | "P";

export type IsirPageSections = Partial<
  Record<PageSection, readonly PageFiling[]>
>;

type PageDetails = {
  trustees?: readonly { role: string; name: string }[] | undefined;
  claimsDeadline?: string | undefined;
  endedOn?: string | undefined;
};

const TITLES = {
  A: "Řízení do úpadku",
  B: "Řízení po úpadku",
  C: "Incidenční spory",
  D: "Ostatní",
  P: "Přihlášky",
} as const satisfies Record<PageSection, string>;

const EXTRA_COLUMNS = {
  A: [],
  B: [],
  C: ["Spisová značka incidenčního sporu"],
  D: [],
  P: ["Platní věřitelé"],
} as const satisfies Record<PageSection, readonly string[]>;

const printedLines = (lines: readonly string[]) =>
  lines
    .map((line, index) =>
      index === 0
        ? `<span class=''>
                ${line}
                &nbsp;
              </span>
              `
        : `<br ><span class='' >${line}</span>`,
    )
    .join("");

const centered = (content: string) => `
            <TD>
              <CENTER>
                ${content}
              </CENTER>
            </TD>`;

const documentCell = (id: string | undefined, absent: string) =>
  centered(
    id === undefined
      ? `<span class=''>${absent}</span>`
      : `<a title="Otevřít dokument k události v novém okně jako PDF" class='' href="/isir/doc/dokument.PDF?id=${id}" target="_blank" >
                       plný text
                       (229 kB)
                     </a>`,
  );

const currentRow = (section: PageSection, filing: PageFiling) => `
          <TR>
            <TD ALIGN="center" nowrap="nowrap">
              <span class=''>
                ${filing.number.replace(" - ", ` - \n                `)}.
              </span>
            </TD>
            <TD ALIGN="center">
              <span class=''>
                ${filing.date}
              </span>
            </TD>
            <td align="center">
              <span class=''>
                ${filing.time}
              </span>
            </td>
            <TD>
              ${printedLines(filing.titles)}
            </TD>
            <td align="center" id='detailElement1' class="hidden" >
              ${printedLines(filing.titles.map((_title, index) => `I_${String(index + 1)}`))}
            </td>${documentCell(filing.documentId, "není k dispozici")}${documentCell(filing.attachmentId, "&nbsp;")}${centered(printedLines(filing.finalOn ?? [""]))}${
              section === "C"
                ? centered(printedLines([filing.dispute ?? ""]))
                : ""
            }${section === "P" ? centered("<span class='' >Věřitel s.r.o.</span>") : ""}${centered(printedLines([filing.appeal ?? ""]))}
          </TR>`;

const row = (section: PageSection, filing: PageFiling) => {
  const printed = currentRow(section, filing);
  return filing.isReplaced === true
    ? printed.replaceAll("class=''", "class='posledniCislo'")
    : printed;
};

const columns = (section: PageSection) => `
        <tr>
          <th width="50">&nbsp;</th>
          <th width="200" colspan="2">Okamžik zveřejnění</th>
          <th width="450">Popis</th>
          <th width="100" id='detailElement0' class="hidden">ID události&nbsp;</th>
          <th width="120">Dokument&nbsp;</th>
          <th width="120">Vedlejší dokument *)</th>
          <th width="120">Datum právní moci</th>${EXTRA_COLUMNS[section]
            .map((column) => `\n          <th width="120">${column}</th>`)
            .join("")}
          <th width="120">Senátní značka VS/NS</th>
        </tr>`;

const tabs = (section: PageSection) => `
      <table class="tabBarTable" id="zalozka${section}_switchtable" style="display:none">
        <tr>
          <td width="70px" class="tabBarSelected">
            <a href="javascript:show('zalozkaA', 'zalozka${section}')" class="tabBarText">&nbsp; Oddíl A &nbsp;</a>
          </td>
        </tr>
      </table>`;

const listing = (section: PageSection, filings: readonly PageFiling[]) => `
    <div id="zalozka${section}">${tabs(section)}
      <h4 id="zalozka_a_nadpis_oddil_${section}">&nbsp; Oddíl ${section} - ${TITLES[section]} &nbsp;</h4>
      <table border="0" cellspacing="0" class="evidenceUpadcuDetailTable">${columns(section)}${filings
        .map((filing) => row(section, filing))
        .join("")}
      </table>${
        filings.length === 0
          ? ""
          : `
<div style="margin-left:15px; margin-top:5px; text-align: center; width: 720pt">
	Zobrazené záznamy: 1-${String(filings.length)} z ${String(filings.length)}
	<br>
</div>`
      }
    </div>`;

const detailHeading = (title: string) => `
  <tr>
    <td colspan="2">
      <a href="evidence_upadcu_detail.do?details&#61;13&amp;id&#61;0" ><img class="dkUpLineMinus" src="../common/images/dkUpLineMinus.bmp" alt="Skrýt sekci" ></a>
    </td>
    <td>
      <h4 class="normal"><strong>${title}</strong></h4>
    </td>
  </tr>`;

const detailRow = (label: string, value: string) => `
  <tr>
    <td width="3%"><div class="dkLeftLine"></div></td>
    <td width="25%">${label}</td>
    <td width="70%"><b>${value}</b></td>
  </tr>`;

const details = ({ trustees = [], claimsDeadline, endedOn }: PageDetails) =>
  [
    detailHeading("Insolvenční správce"),
    ...trustees.flatMap(({ role, name }) => [
      detailRow(
        role,
        `
        <font color="#000000">
          ${name}
          <a href="/InsSpravci/public/detailFyzOs.jsp?osoba=1&adresa=2">(viz seznam insolvenčních správců)</a>
        </font>
      `,
      ),
      detailRow("- kancelář:", "Příbram, Jeřabinová 1, PSČ 261 01"),
    ]),
    `
  <tr>
    <td colspan="3">
      &nbsp;
    </td>
  </tr>`,
    detailHeading("Historie insolvenčního řízení"),
    detailRow("Datum poslední zveřejněné události", "17.12.2026 (B-45)"),
    detailRow("Konec lhůty pro přihlášení pohledávek", claimsDeadline ?? ""),
    detailRow("Datum skončení insolvenčního řízení", endedOn ?? ""),
    detailRow("", "<br><i>„Lhůta pro podání odvolání činí 15 dnů.“</i>"),
  ].join("");

export const isirDocketPageHtml = (
  fileNumber: string,
  sections: IsirPageSections,
  stated: PageDetails = {},
) => `<!DOCTYPE html>
<html>
<head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8"></head>
<body>
<table cellspacing="0" cellpadding="0" width="900px" border="0" class="evidenceUpadcuDetail">
  <tr>
    <td colspan="2"><strong> <font color="#1f6734">Prohlášený konkurs</font> </strong></td>
  </tr>
  <tr>
    <td>Spisová značka</td>
    <td>
      <strong>
        ${fileNumber}
      </strong>
      vedená u <strong>Krajského soudu</strong>
    </td>
  </tr>${details(stated)}
</table>${(["A", "B", "C", "D", "P"] as const)
  .map((section) => listing(section, sections[section] ?? []))
  .join("")}
</body>
</html>`;
