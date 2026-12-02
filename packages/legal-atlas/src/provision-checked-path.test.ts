/**
 * A profile-checked path is made only by its profile's check: not by a
 * spread, an object literal, a valibot brand or a selection read from
 * storage, and not by anything a package export hands out. A renderer
 * refuses one another profile checked.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import { ADMITTED_PROVISION_PROFILES } from "./provision-citation-profiles";
import type { ProvisionPath } from "./provision-citation-resolve";
import {
  checkProvisionPathWithProfile,
  renderProvisionAnchor,
  renderSubdivisionCitation,
} from "./provision-citation-resolve-tools";
import {
  decodeProvisionSelectionWire,
  encodeProvisionSelectionWire,
} from "./provision-path-schema";
import { profileChecked } from "./provision-profile-checked";

const CZECH = ADMITTED_PROVISION_PROFILES.CZE;
const SLOVAK = ADMITTED_PROVISION_PROFILES.SVK;

const PATH: ProvisionPath = {
  unit: "section",
  section: 5,
  sectionSuffix: null,
  subsection: "2",
  letter: null,
  point: null,
};

const checked = checkProvisionPathWithProfile(CZECH, PATH).unwrap(
  "the Czech profile spells this path",
);

const refusal = (result: ReturnType<typeof renderProvisionAnchor>) =>
  result.isOk() ? "rendered" : result.error.reason;

describe("a profile-checked path", () => {
  test("renders for the profile that checked it", () => {
    expect(renderProvisionAnchor(CZECH, checked).unwrap()).toBe("par_5-odst_2");
    expect(renderSubdivisionCitation(CZECH, checked).unwrap()).toBe("odst. 2");
  });

  test("is refused, typed, by another profile's renderer", () => {
    expect(refusal(renderProvisionAnchor(SLOVAK, checked))).toBe(
      "checked-by-another-profile",
    );
    expect(refusal(renderSubdivisionCitation(SLOVAK, checked))).toBe(
      "checked-by-another-profile",
    );
  });

  test("holds a frozen copy: changing what was checked changes nothing", () => {
    const mutable = { ...PATH };
    const held = checkProvisionPathWithProfile(CZECH, mutable).unwrap(
      "the Czech profile spells this path",
    );
    mutable.book = "6";
    expect(held.value).toEqual(PATH);
    expect(Object.isFrozen(held.value)).toBe(true);
    expect(renderProvisionAnchor(CZECH, held).unwrap()).toBe("par_5-odst_2");
  });

  test("is frozen: redefining its value changes nothing a renderer reads", () => {
    const held = checkProvisionPathWithProfile(CZECH, PATH).unwrap(
      "the Czech profile spells this path",
    );
    expect(Object.isFrozen(held)).toBe(true);
    expect(() =>
      Object.defineProperty(held, "value", {
        value: { ...PATH, section: 100_000 },
      }),
    ).toThrow(TypeError);
    expect(renderProvisionAnchor(CZECH, held).unwrap()).toBe("par_5-odst_2");
  });

  test("is frozen: replacing its profile check changes nothing a renderer reads", () => {
    const held = checkProvisionPathWithProfile(CZECH, PATH).unwrap(
      "the Czech profile spells this path",
    );
    expect(() => {
      held.checkedBy = () => true;
    }).toThrow(TypeError);
    expect(Object.isFrozen(Object.getPrototypeOf(held))).toBe(true);
    expect(refusal(renderProvisionAnchor(SLOVAK, held))).toBe(
      "checked-by-another-profile",
    );
  });

  test("cannot be made by a spread, a literal, a brand or a stored selection", () => {
    const branded = v.parse(
      v.pipe(
        v.custom<ProvisionPath>(() => true),
        v.brand("ProfileChecked"),
      ),
      PATH,
    );
    const stored = decodeProvisionSelectionWire(
      encodeProvisionSelectionWire({
        ...PATH,
        book: "6",
        sentence: null,
        openEnded: false,
      }).unwrap("the wire stores this selection"),
    ).unwrap("the wire reads it back");
    // oxlint-disable-next-line typescript/no-misused-spread -- the plain copy a spread makes is what must be refused
    const spreadCopy = { ...checked };
    const attempts = [
      // @ts-expect-error a spread of a checked path is a plain object
      () => renderProvisionAnchor(CZECH, spreadCopy),
      // @ts-expect-error a checked path's value with a part added is a plain object
      () => renderProvisionAnchor(CZECH, { ...checked.value, book: "6" }),
      // @ts-expect-error an object literal is not a checked path
      () => renderProvisionAnchor(CZECH, PATH),
      // @ts-expect-error a value under valibot's brand is not a checked path
      () => renderProvisionAnchor(CZECH, branded),
      // @ts-expect-error a selection read from storage has not been checked
      () => renderProvisionAnchor(CZECH, stored),
    ];
    // Forced past its type, each is refused at run time as well.
    for (const attempt of attempts) {
      expect(refusal(attempt())).toBe("not-checked");
    }
  });
});

describe("the marker that makes a checked path", () => {
  const entries = Object.values(
    v.parse(
      v.object({
        exports: v.record(v.string(), v.object({ import: v.string() })),
      }),
      JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
      ),
    ).exports,
  ).map(({ import: path }) => path);

  test("is reachable from no package export", async () => {
    const reachable: string[] = [];
    for (const entry of entries) {
      const exported: Record<string, unknown> = await import(
        new URL(`../${entry}`, import.meta.url).href
      );
      for (const [name, value] of Object.entries(exported)) {
        if (value === profileChecked) {
          reachable.push(`${entry}: ${name}`);
        }
      }
    }
    expect(entries.length).toBeGreaterThan(20);
    expect(reachable).toEqual([]);
  });
});
