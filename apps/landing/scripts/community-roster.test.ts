import { expect, test } from "bun:test";

import { rosterSchema } from "../src/data/community";

const person = {
  name: "Alex Example",
  country: "DE",
  photo: "sample.webp",
  x: 382,
  y: 65,
};

test("a minimal roster needs no per-portrait styling or extra locations", () => {
  const roster = rosterSchema.parse({ people: [person] });
  expect(roster.people).toMatchObject([person]);
  expect(roster.otherLocations).toEqual([]);
});

test("incomplete or unusable roster entries stop the build", () => {
  for (const data of [
    {},
    { people: [] },
    { people: [person], otherLocations: [{ x: 0, y: 336 }] },
    ...[
      { name: " " },
      { photo: "" },
      { photo: "sample.jpg" },
      { country: "ZZ" },
      { x: 791 },
      { y: -1 },
      { zoom: 0 },
      { origin: "center" },
    ].map((fields) => ({ people: [person, { ...person, ...fields }] })),
  ]) {
    expect(rosterSchema.safeParse(data).success).toBe(false);
  }
});
