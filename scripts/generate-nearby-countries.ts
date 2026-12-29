#!/usr/bin/env bun
/**
 * Regenerates `apps/web/src/i18n/generated/nearby-countries.ts`, which says for
 * every country which ones a person there is likely to pick too. Computed from
 * two pinned packages. The API also receives CLDR’s primary zones for
 * countries with several time zones:
 *
 * - Natural Earth's 1:10m countries (`world-atlas`) say who borders whom, how
 *   long the border is, and how far apart two coasts are;
 * - Unicode CLDR (`cldr-core`) says which languages are official where, which
 *   of them are mutually understood, and which countries form a region or a
 *   union.
 *
 * Land neighbours come first: those a language is shared with, those in the
 * same union, those in the same region, then the longer border. A country with
 * few of them, such as an island, is filled up with the nearest ones.
 *
 * Modes:
 *   --check    compare with the committed file; exit 1 on drift (default)
 *   --write    overwrite the committed file
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import { COUNTRY_CODES } from "../packages/country-codes/src/codes";
import type { CountryCode } from "../packages/country-codes/src/codes";
import {
  formattedLikeRepository,
  writeOrCheckArtifacts,
} from "./generated-artifacts";

const OUTPUT_PATH = path.join(
  import.meta.dir,
  "../apps/web/src/i18n/generated/nearby-countries.ts",
);

const readPackaged = async <TSchema extends v.GenericSchema>(
  url: string,
  schema: TSchema,
) => {
  const contents: unknown = JSON.parse(
    await readFile(fileURLToPath(url), "utf-8"),
  );
  return v.parse(schema, contents);
};

const ringsSchema = v.array(v.array(v.number()));
const pairSchema = v.tuple([v.number(), v.number()]);
const namedSchema = v.object({ name: v.string() });

const worldAtlas = await readPackaged(
  import.meta.resolve("world-atlas/countries-10m.json"),
  v.object({
    transform: v.object({ scale: pairSchema, translate: pairSchema }),
    arcs: v.array(v.array(pairSchema)),
    objects: v.object({
      countries: v.object({
        geometries: v.array(
          v.variant("type", [
            v.object({
              type: v.literal("Polygon"),
              id: v.optional(v.string()),
              properties: namedSchema,
              arcs: ringsSchema,
            }),
            v.object({
              type: v.literal("MultiPolygon"),
              id: v.optional(v.string()),
              properties: namedSchema,
              arcs: v.array(ringsSchema),
            }),
          ]),
        ),
      }),
    }),
  }),
);
const { primaryZones } = (
  await readPackaged(
    import.meta.resolve("cldr-core/supplemental/primaryZones.json"),
    v.object({
      supplemental: v.object({
        primaryZones: v.record(v.string(), v.string()),
      }),
    }),
  )
).supplemental;

const { codeMappings } = (
  await readPackaged(
    import.meta.resolve("cldr-core/supplemental/codeMappings.json"),
    v.object({
      supplemental: v.object({
        codeMappings: v.record(
          v.string(),
          v.object({ _numeric: v.optional(v.string()) }),
        ),
      }),
    }),
  )
).supplemental;
const { territoryContainment } = (
  await readPackaged(
    import.meta.resolve("cldr-core/supplemental/territoryContainment.json"),
    v.object({
      supplemental: v.object({
        territoryContainment: v.record(
          v.string(),
          v.object({ _contains: v.array(v.string()) }),
        ),
      }),
    }),
  )
).supplemental;
const { territoryInfo } = (
  await readPackaged(
    import.meta.resolve("cldr-core/supplemental/territoryInfo.json"),
    v.object({
      supplemental: v.object({
        territoryInfo: v.record(
          v.string(),
          v.object({
            _population: v.pipe(v.string(), v.toNumber()),
            languagePopulation: v.optional(
              v.record(
                v.string(),
                v.object({ _officialStatus: v.optional(v.string()) }),
              ),
              {},
            ),
          }),
        ),
      }),
    }),
  )
).supplemental;
const { languageMatch } = (
  await readPackaged(
    import.meta.resolve("cldr-core/supplemental/languageMatching.json"),
    v.object({
      supplemental: v.object({
        languageMatching: v.object({
          "written-new": v.object({
            languageMatch: v.array(
              v.object({
                _desired: v.string(),
                _supported: v.string(),
                _distance: v.number(),
                _oneway: v.optional(v.unknown()),
              }),
            ),
          }),
        }),
      }),
    }),
  )
).supplemental.languageMatching["written-new"];

/** How many countries every country gets at least. */
const LEAST = 4;

/** Languages this near are read without a translation (Czech and Slovak). */
const UNDERSTOOD_LANGUAGE_DISTANCE = 20;

/** Beyond this from a country's largest part, a part is an overseas one: its
 *  borders say nothing about the country (France and Brazil). */
const OVERSEAS_RADIANS = 2000 / 6371;

/** Features the base map draws without a numeric code of their own. */
const UNNUMBERED: Readonly<Partial<Record<CountryCode, string>>> = {
  XK: "Kosovo",
};

type Point = readonly [x: number, y: number, z: number];
type Part = { arcs: ReadonlySet<number>; points: readonly Point[] };

const { scale, translate } = worldAtlas.transform;
const RADIANS = Math.PI / 180;

const arcs = worldAtlas.arcs.map((arc) => {
  let x = 0;
  let y = 0;
  return arc.map(([dx, dy]): Point => {
    x += dx;
    y += dy;
    const longitude = (x * scale[0] + translate[0]) * RADIANS;
    const latitude = (y * scale[1] + translate[1]) * RADIANS;
    return [
      Math.cos(latitude) * Math.cos(longitude),
      Math.cos(latitude) * Math.sin(longitude),
      Math.sin(latitude),
    ];
  });
});

const closeness = (a: Point, b: Point) =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const angle = (cosine: number) => Math.acos(Math.min(1, cosine));

const arcLengths = arcs.map((points) => {
  let length = 0;
  for (const [index, point] of points.entries()) {
    const next = points[index + 1];
    length += next === undefined ? 0 : angle(closeness(point, next));
  }
  return length;
});

const distance = (a: readonly Point[], b: readonly Point[]) => {
  let nearest = -1;
  for (const from of a) {
    for (const to of b) {
      nearest = Math.max(nearest, closeness(from, to));
    }
  }
  return angle(nearest);
};

/** Enough of a coast to measure from. */
const sampled = (points: readonly Point[], most: number) => {
  const step = Math.ceil(points.length / most);
  return points.filter((_, index) => index % step === 0);
};

const partOf = (rings: readonly (readonly number[])[]): Part => {
  // A negative index is the same arc read backwards.
  const own = new Set(rings.flat().map((arc) => (arc < 0 ? -arc - 1 : arc)));
  return { arcs: own, points: [...own].flatMap((arc) => arcs[arc] ?? []) };
};

const partsOf = (code: CountryCode): Part[] => {
  const numeric = codeMappings[code]?._numeric;
  const parts = worldAtlas.objects.countries.geometries
    .filter((geometry) =>
      geometry.id === undefined
        ? geometry.properties.name === UNNUMBERED[code]
        : geometry.id === numeric,
    )
    .flatMap((geometry) =>
      geometry.type === "Polygon"
        ? [partOf(geometry.arcs)]
        : geometry.arcs.map(partOf),
    )
    .toSorted((a, b) => b.points.length - a.points.length);
  const [main] = parts;
  if (main === undefined) {
    return [];
  }
  const mainland = sampled(main.points, 100);
  return parts.filter(
    (part) =>
      part === main ||
      distance(mainland, sampled(part.points, 20)) <= OVERSEAS_RADIANS,
  );
};

const shapes = new Map(
  COUNTRY_CODES.map((code) => {
    const parts = partsOf(code);
    return [
      code,
      {
        arcs: new Set(parts.flatMap((part) => [...part.arcs])),
        points: sampled(
          parts.flatMap(({ points }) => points),
          150,
        ),
      },
    ] as const;
  }),
);

const containment = new Map(
  Object.entries(territoryContainment).map(
    ([group, { _contains }]) => [group, _contains] as const,
  ),
);
const members = (group: string): ReadonlySet<string> =>
  new Set(
    (containment.get(group) ?? []).flatMap((member) => [
      member,
      ...(containment.has(member) && member !== group ? members(member) : []),
    ]),
  );
const europeanUnion = members("EU");
const unitedNations = members("UN");
const continents = ["002", "019", "142", "150", "009"].map(members);
const regions = [...containment.keys()]
  .filter((group) => /^\d{3}$/u.test(group))
  .filter((group) =>
    (containment.get(group) ?? []).some((member) => /^[A-Z]{2}$/u.test(member)),
  )
  .map(members);
const together = (
  groups: readonly ReadonlySet<string>[],
  a: CountryCode,
  b: CountryCode,
) => groups.some((group) => group.has(a) && group.has(b));

const officialLanguages = (code: CountryCode) =>
  Object.entries(territoryInfo[code]?.languagePopulation ?? {})
    .filter(([, { _officialStatus }]) =>
      ["official", "de_facto_official"].includes(_officialStatus ?? ""),
    )
    .map(([tag]) => tag.split("_").at(0) ?? tag);

const understood = new Set(
  languageMatch
    .filter(
      (match) =>
        match._oneway === undefined &&
        match._distance <= UNDERSTOOD_LANGUAGE_DISTANCE,
    )
    .flatMap(({ _desired: a, _supported: b }) => [`${a} ${b}`, `${b} ${a}`]),
);
const languageIsShared = (a: CountryCode, b: CountryCode) =>
  officialLanguages(a).some((one) =>
    officialLanguages(b).some(
      (other) => one === other || understood.has(`${one} ${other}`),
    ),
  );

type Nearby = {
  code: CountryCode;
  language: boolean;
  union: boolean;
  region: boolean;
};
const relation = (from: CountryCode, code: CountryCode): Nearby => ({
  code,
  language: languageIsShared(from, code),
  union: europeanUnion.has(from) && europeanUnion.has(code),
  region: together(regions, from, code),
});

/** Yes before no. */
const first = (a: boolean, b: boolean) => Number(b) - Number(a);

const landNeighbours = (from: CountryCode) =>
  COUNTRY_CODES.filter((code) => code !== from)
    .map((code) => ({
      ...relation(from, code),
      border: [...(shapes.get(from)?.arcs ?? [])]
        .filter((arc) => shapes.get(code)?.arcs.has(arc))
        .reduce((sum, arc) => sum + (arcLengths[arc] ?? 0), 0),
    }))
    .filter(({ border }) => border > 0)
    .toSorted(
      (a, b) =>
        first(a.language, b.language) ||
        first(a.union, b.union) ||
        first(a.region, b.region) ||
        b.border - a.border,
    );

/** The nearest states of the continent or the union, nearer by a language or a
 *  region in common; without a shape on the map, the largest of the region. */
const nearestStates = (from: CountryCode, known: ReadonlySet<CountryCode>) => {
  const own = shapes.get(from)?.points ?? [];
  const isDrawn = own.length > 0;
  return COUNTRY_CODES.filter(
    (code) => code !== from && !known.has(code) && unitedNations.has(code),
  )
    .map((code) => {
      const related = relation(from, code);
      const ease = (related.language ? 3 : 1) * (related.region ? 1.5 : 1);
      return {
        ...related,
        near: related.union || together(continents, from, code),
        far: isDrawn
          ? distance(own, shapes.get(code)?.points ?? []) / ease
          : -(territoryInfo[code]?._population ?? 0) * ease,
      };
    })
    .toSorted(
      (a, b) =>
        first(a.near, b.near) ||
        first(a.union, b.union) ||
        (isDrawn ? 0 : first(a.region, b.region)) ||
        a.far - b.far,
    );
};

const nearbyOf = (from: CountryCode): CountryCode[] => {
  const land = landNeighbours(from).map(({ code }) => code);
  return [
    ...land,
    ...nearestStates(from, new Set(land))
      .slice(0, Math.max(0, LEAST - land.length))
      .map(({ code }) => code),
  ];
};

/** A tuple type keeps every answer non-empty, the record keeps it total. */
const renderSource = () =>
  [
    "// Generated by scripts/generate-nearby-countries.ts. Do not edit by hand.",
    "",
    'import type { CountryCode } from "@stll/country-codes";',
    "",
    "/** The countries a person in each one is likely to pick too, likeliest first. */",
    "export const NEARBY_COUNTRIES = {",
    ...COUNTRY_CODES.map(
      (code) => `  ${code}: ${JSON.stringify(nearbyOf(code))},`,
    ),
    "} as const satisfies Record<",
    "  CountryCode,",
    "  readonly [CountryCode, ...CountryCode[]]",
    ">;",
    "",
  ].join("\n");

if (import.meta.main) {
  process.exit(
    await writeOrCheckArtifacts(
      [
        {
          path: path.join(
            import.meta.dir,
            "../apps/api/src/lib/primary-zones.gen.json",
          ),
          contents: await formattedLikeRepository(
            JSON.stringify(primaryZones),
            "json",
          ),
        },
        {
          path: OUTPUT_PATH,
          contents: await formattedLikeRepository(renderSource(), "ts"),
        },
      ],
      { write: process.argv.includes("--write"), matched: "their inputs" },
    ),
  );
}
