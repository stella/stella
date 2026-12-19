import { expect, test } from "bun:test";

import { parseBoeListing, parseBoeSummary } from "./es-tc-boe-summary";

const date = "20250714";
const pdf = "https://www.boe.es/boe/dias/2025/07/14/pdfs/";
const issueId = "BOE-S-2025-168";
const makeItem = (id: string) => ({
  identificador: id,
  titulo: "Sentencia 3/2025",
  url_html: `https://www.boe.es/diario_boe/txt.php?id=${id}`,
  url_xml: `https://www.boe.es/diario_boe/xml.php?id=${id}`,
  url_pdf: {
    texto: `${pdf}${id}.pdf`,
    pagina_inicial: "301",
    pagina_final: "304",
  },
});
const original = makeItem("BOE-A-2025-301");
const correction = {
  ...makeItem("BOE-A-2025-302"),
  titulo: "Corrección de errores de la Sentencia 3/2025",
};
const makeSection = (texto: unknown) => ({
  codigo: "T",
  nombre: "T.C. Sección del Tribunal Constitucional",
  departamento: { codigo: "1410", nombre: "TRIBUNAL CONSTITUCIONAL", texto },
});
const summary = (seccion: unknown) => ({
  status: { code: "200" },
  data: {
    sumario: {
      metadatos: { publicacion: "BOE", fecha_publicacion: date },
      diario: {
        numero: "168",
        sumario_diario: {
          identificador: issueId,
          url_pdf: { texto: `${pdf}${issueId}.pdf` },
        },
        seccion,
      },
    },
  },
});
const regular = { ...makeSection({ item: original }), codigo: "1" };
const input = summary([
  regular,
  makeSection({
    epigrafe: [
      { nombre: "Sentencias", item: [original, original] },
      { nombre: "Correcciones", item: correction },
    ],
  }),
]);

test("only supplement items survive, with their own issue, heading and formats", () => {
  const listings = parseBoeSummary(input, date);
  expect(listings?.map(({ item }) => item)).toEqual([original, correction]);
  const first = listings?.at(0);
  expect(first).toMatchObject({
    date,
    issueId,
    context: { epigrafe: { nombre: "Sentencias" } },
  });
  expect(JSON.stringify(first)).not.toContain(correction.identificador);
  expect(parseBoeListing(first)).toEqual(first ?? null);
  expect(parseBoeListing({ ...first, issueId: "BOE-S-2025-169" })).toBeNull();
  expect(parseBoeSummary(summary(regular), date)).toEqual([]);
});

test("direct historical items need neither HTML nor XML", () => {
  const item = {
    identificador: "BOE-T-2025-11",
    titulo: "Sentencia 5/2025",
    url_pdf: { texto: `${pdf}T00001-00004.pdf` },
  };
  expect(
    parseBoeSummary(summary(makeSection({ item })), date)?.at(0)?.item,
  ).toEqual(item);
});

test("a conflicting duplicate or malformed supplement cannot certify a partial issue", () => {
  for (const item of [
    { ...original, titulo: "Otro título" },
    { ...original, url_html: correction.url_html },
    { ...original, url_xml: "https://example.org" },
    { ...original, url_pdf: correction.url_pdf },
    { ...original, identificador: "invalid" },
    null,
  ]) {
    expect(
      parseBoeSummary(summary(makeSection({ item: [original, item] })), date),
    ).toBeNull();
  }
  expect(parseBoeSummary(summary(makeSection({})), date)).toBeNull();
  expect(parseBoeSummary(input, "20250715")).toBeNull();
  expect(
    parseBoeSummary({ ...input, status: { code: "404" } }, date),
  ).toBeNull();
});
