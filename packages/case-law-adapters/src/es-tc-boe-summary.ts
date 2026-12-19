import * as v from "valibot";

import { parsePlainDate } from "@stll/time";

const TC_SECTION = "T";
const BOE = "https://www.boe.es";
const nonEmpty = v.pipe(v.string(), v.nonEmpty());
const daySchema = v.pipe(
  v.string(),
  v.regex(/^\d{8}$/u),
  v.check((date) => {
    const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
    return parsePlainDate(iso) !== null;
  }),
);
const many = <S extends v.GenericSchema>(schema: S) =>
  v.union([
    v.pipe(v.array(schema), v.nonEmpty()),
    v.pipe(
      schema,
      v.transform((value) => [value]),
    ),
  ]);

const pdf = v.looseObject({ texto: nonEmpty });
export const BOE_ITEM_ID = /^BOE-[AT]-\d{4}-\d+$/u;
const itemSchema = v.looseObject({
  identificador: v.pipe(v.string(), v.regex(BOE_ITEM_ID)),
  titulo: nonEmpty,
  control: v.optional(nonEmpty),
  url_pdf: pdf,
  url_xml: v.optional(nonEmpty),
  url_html: v.optional(nonEmpty),
});
const metadata = v.looseObject({
  publicacion: v.literal("BOE"),
  fecha_publicacion: daySchema,
});
const issueFields = {
  numero: v.pipe(v.string(), v.regex(/^\d+$/u)),
  sumario_diario: v.looseObject({ identificador: nonEmpty, url_pdf: pdf }),
};
const departmentFields = { codigo: v.literal("1410"), nombre: nonEmpty };
const sectionFields = { codigo: v.literal(TC_SECTION), nombre: nonEmpty };
const headingFields = { nombre: nonEmpty };
const listingSchema = v.object({
  date: daySchema,
  issueId: nonEmpty,
  item: itemSchema,
  context: v.object({
    metadatos: metadata,
    diario: v.looseObject(issueFields),
    seccion: v.looseObject(sectionFields),
    departamento: v.looseObject(departmentFields),
    texto: v.optional(v.looseObject({})),
    epigrafe: v.optional(v.looseObject(headingFields)),
  }),
});
export type BoeListing = v.InferOutput<typeof listingSchema>;

const pdfDirectory = (date: string) =>
  `${BOE}/boe/dias/${date.slice(0, 4)}/${date.slice(4, 6)}/${date.slice(6)}/pdfs/`;
function matchesIssue(
  { numero, sumario_diario }: BoeListing["context"]["diario"],
  date: string,
) {
  const id = `BOE-S-${date.slice(0, 4)}-${numero}`;
  return (
    sumario_diario.identificador === id &&
    sumario_diario.url_pdf.texto === `${pdfDirectory(date)}${id}.pdf`
  );
}

export function parseBoeListing(input: unknown): BoeListing | null {
  const parsed = v.safeParse(listingSchema, input);
  if (!parsed.success) {
    return null;
  }
  const { context, date, issueId, item } = parsed.output;
  const id = item.identificador;
  const prefix = pdfDirectory(date);
  const file = item.url_pdf.texto.slice(prefix.length);
  // Historical supplements use a printed page range instead of the item ID.
  if (
    context.metadatos.fecha_publicacion !== date ||
    !matchesIssue(context.diario, date) ||
    issueId !== context.diario.sumario_diario.identificador ||
    id.slice(6, 10) !== date.slice(0, 4) ||
    (item.url_html !== undefined &&
      item.url_html !== `${BOE}/diario_boe/txt.php?id=${id}`) ||
    (item.url_xml !== undefined &&
      item.url_xml !== `${BOE}/diario_boe/xml.php?id=${id}`) ||
    !item.url_pdf.texto.startsWith(prefix) ||
    (file !== `${id}.pdf` && !/^T\d+-\d+\.pdf$/u.test(file))
  ) {
    return null;
  }
  return parsed.output;
}

const groups = {
  item: v.optional(many(itemSchema)),
  epigrafe: v.optional(
    many(v.looseObject({ ...headingFields, item: many(itemSchema) })),
  ),
};
const supplement = v.looseObject({
  ...sectionFields,
  departamento: many(
    v.looseObject({
      ...departmentFields,
      ...groups,
      texto: v.optional(v.looseObject(groups)),
    }),
  ),
});
const summary = v.object({
  status: v.object({ code: v.literal("200") }),
  data: v.object({
    sumario: v.object({
      metadatos: metadata,
      diario: many(
        v.looseObject({
          ...issueFields,
          seccion: many(v.looseObject({ codigo: nonEmpty })),
        }),
      ),
    }),
  }),
});

export function parseBoeSummary(
  input: unknown,
  date: string,
): BoeListing[] | null {
  const parsed = v.safeParse(summary, input);
  if (!parsed.success) {
    return null;
  }
  const { metadatos, diario: issues } = parsed.output.data.sumario;
  if (metadatos.fecha_publicacion !== date) {
    return null;
  }
  const listings = new Map<string, BoeListing>();
  for (const { seccion: sections, ...diario } of issues) {
    const issueId = diario.sumario_diario.identificador;
    if (!matchesIssue(diario, date)) {
      return null;
    }
    for (const section of sections) {
      if (section.codigo !== TC_SECTION) {
        continue;
      }
      const validated = v.safeParse(supplement, section);
      if (!validated.success) {
        return null;
      }
      const { departamento: departments, ...seccion } = validated.output;
      for (const { texto, item, epigrafe, ...departamento } of departments) {
        const context: BoeListing["context"] = {
          metadatos,
          diario,
          seccion,
          departamento,
        };
        const containers = [{ item, epigrafe, context }];
        if (texto) {
          const { item: direct, epigrafe: headings, ...extra } = texto;
          containers.push({
            item: direct,
            epigrafe: headings,
            context: { ...context, texto: extra },
          });
        }
        const entries = containers.flatMap((container) => [
          ...(container.item ?? []).map((row) => ({
            item: row,
            context: container.context,
          })),
          ...(container.epigrafe ?? []).flatMap(({ item: rows, ...heading }) =>
            rows.map((row) => ({
              item: row,
              context: { ...container.context, epigrafe: heading },
            })),
          ),
        ]);
        if (entries.length === 0) {
          return null;
        }
        for (const entry of entries) {
          const listing = parseBoeListing({ ...entry, issueId, date });
          if (!listing) {
            return null;
          }
          const id = listing.item.identificador;
          const previous = listings.get(id);
          if (
            previous &&
            JSON.stringify(previous) !== JSON.stringify(listing)
          ) {
            return null;
          }
          listings.set(id, listing);
        }
      }
    }
  }
  return [...listings.values()];
}
