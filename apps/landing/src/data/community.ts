import { z } from "astro/zod";
import { readFileSync } from "node:fs";

import countries from "./community-countries.json";
import { communityFile as path } from "./env";

const point = z.object({
  x: z.number().min(0).max(790),
  y: z.number().min(0).max(335),
});

export const rosterSchema = z.object({
  people: z
    .array(
      point.extend({
        name: z.string().trim().min(1),
        country: z.string().refine((code) => Object.hasOwn(countries, code)),
        location: z.record(z.string(), z.string().trim().min(1)).optional(),
        photo: z.string().regex(/^[a-z0-9_-]+\.webp$/u),
        zoom: z.number().min(1).max(8).default(1),
        origin: z
          .string()
          .regex(/^(?:0|\d{1,2}%|100%) (?:0|\d{1,2}%|100%)$/u)
          .default("50% 50%"),
        brightness: z.number().positive().max(2).default(1),
        mask: z.literal("graduation").optional(),
      }),
    )
    .min(1),
  otherLocations: z.array(point).default([]),
});

const example = {
  people: [
    { name: "Alex Example", country: "DE", x: 382, y: 65, photo: "alex.webp" },
    { name: "Sam Example", country: "IT", x: 395, y: 87, photo: "sam.webp" },
    { name: "Kim Example", country: "GB", x: 359, y: 63, photo: "kim.webp" },
  ],
};
export const { people: community, otherLocations } = rosterSchema.parse(
  path ? JSON.parse(readFileSync(path, "utf-8")) : example,
);
export const useExamples = !path;
