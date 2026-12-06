import type { Block, HeadingLevel } from "@stll/legal-ast/document-ast";

/**
 * An abridged consolidation of the Czech Business Corporations Act
 * (90/2012 Sb.) in e-Sbírka's anchor grammar: the general part's rule on
 * financial assistance (§ 41), and the form-specific rules the Act gives
 * the limited liability company (Title IV: § 190, § 200) and the
 * joint-stock company (Title V: § 311, § 421). Statutory wording is public;
 * it is shortened here, and the chapter (`Díl`) titles stand for the
 * Act's own.
 *
 * Synthetic: a constructed input for the in-act query and its coverage
 * eval, not a captured publisher document.
 */

const heading = (
  anchorId: string,
  level: HeadingLevel,
  text: string,
): Block => ({
  id: `h-${anchorId}`,
  anchorId,
  type: "heading",
  level,
  inlines: [{ type: "text", text }],
  plainText: text,
});

const paragraph = (anchorId: string, text: string): Block => ({
  id: `p-${anchorId}`,
  anchorId,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
});

export const BUSINESS_CORPORATIONS_ACT_ELI =
  "https://www.e-sbirka.cz/eli/cz/sb/2012/90";

export const BUSINESS_CORPORATIONS_ACT_EXCERPT_BLOCKS: readonly Block[] = [
  heading("cast_1", 1, "ČÁST PRVNÍ\nOBCHODNÍ KORPORACE"),
  heading("cast_1-hlava_1", 2, "HLAVA I\nZÁKLADNÍ USTANOVENÍ"),
  heading("cast_1-hlava_1-dil_6", 3, "Díl 6\nPodíl"),
  heading("par_40", 4, "§ 40"),
  paragraph(
    "par_40-odst_1",
    "(1) Obchodní korporace nesmí rozdělit zisk nebo jiné vlastní zdroje, pokud by si tím přivodila úpadek.",
  ),
  heading("par_41", 4, "§ 41"),
  paragraph(
    "par_41-frag_1",
    "Ustanovení § 40 odst. 3 platí obdobně při poskytnutí zálohy, zápůjčky nebo úvěru obchodní korporací pro účely získání jejích podílů nebo poskytnutí zajištění obchodní korporací pro tyto účely (dále jen „finanční asistence“) a při nabývání akcií zaměstnanci za zvýhodněných podmínek.",
  ),
  heading("cast_1-hlava_4", 2, "HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM"),
  heading("cast_1-hlava_4-dil_3", 3, "Díl 3\nOrgány společnosti"),
  heading("par_190", 4, "§ 190"),
  paragraph("par_190-odst_1", "(1) Valná hromada rozhoduje usnesením."),
  paragraph("par_190-odst_2", "(2) Do působnosti valné hromady patří"),
  paragraph(
    "par_190-odst_2-pism_a",
    "a) rozhodování o změně obsahu společenské smlouvy, určí-li tak společenská smlouva nebo zákon,",
  ),
  paragraph("par_190-odst_2-pism_k", "k) schválení finanční asistence,"),
  paragraph(
    "par_190-odst_3",
    "(3) Valná hromada si může vyhradit rozhodování případů, které podle tohoto zákona náleží do působnosti jiného orgánu společnosti.",
  ),
  heading("par_200", 4, "§ 200"),
  paragraph("par_200-frag_1", "Finanční asistence"),
  paragraph(
    "par_200-odst_1",
    "(1) Neurčí-li společenská smlouva další podmínky, může společnost poskytnout finanční asistenci, jestliže",
  ),
  paragraph(
    "par_200-odst_1-pism_a",
    "a) finanční asistence je poskytnuta za spravedlivých podmínek, zejména pokud jde o úročení nebo zajištění finanční asistence ve prospěch společnosti,",
  ),
  paragraph(
    "par_200-odst_2",
    "(2) Zprávu podle odstavce 1 písm. b) uloží společnost do sbírky listin bez zbytečného odkladu poté, co valná hromada finanční asistenci schválí.",
  ),
  heading("cast_1-hlava_5", 2, "HLAVA V\nAKCIOVÁ SPOLEČNOST"),
  heading("cast_1-hlava_5-dil_2", 3, "Díl 2\nAkcie a základní kapitál"),
  heading("par_311", 4, "Finanční asistence\n§ 311"),
  paragraph(
    "par_311-frag_1",
    "Finanční asistenci může společnost poskytnout, určí-li tak stanovy a za splnění alespoň těchto podmínek",
  ),
  paragraph(
    "par_311-pism_c",
    "c) poskytnutí finanční asistence předem schválí valná hromada, a to na základě zprávy představenstva nebo správní rady podle písmene d); k přijetí rozhodnutí je potřebný souhlas alespoň dvou třetin hlasů přítomných akcionářů,",
  ),
  heading("cast_1-hlava_5-dil_4", 3, "Díl 4\nOrgány společnosti"),
  heading("par_421", 4, "Působnost valné hromady\n§ 421"),
  paragraph("par_421-odst_1", "(1) Valná hromada rozhoduje usnesením."),
  paragraph("par_421-odst_2", "(2) Do působnosti valné hromady náleží"),
  paragraph(
    "par_421-odst_2-pism_a",
    "a) rozhodování o změně stanov, nejde-li o změnu v důsledku zvýšení základního kapitálu pověřeným představenstvem nebo správní radou,",
  ),
  paragraph(
    "par_421-odst_3",
    "(3) Valná hromada si nemůže vyhradit rozhodování případů, které do její působnosti nesvěřuje tento zákon nebo stanovy.",
  ),
];
