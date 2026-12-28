import { panic } from "better-result";
import { expect, test } from "bun:test";
import { load as loadOriginal } from "cheerio";

import {
  digest,
  loaderModes,
  readLoaderFixtures,
} from "../tests/helpers/loader-equivalence-fixtures";
import { load } from "./load";
import goldens from "./loader-goldens.json";

const fixtures = await readLoaderFixtures();
const fixturesByPath = new Map(fixtures.map(({ path, html }) => [path, html]));
const archivedPaths = [...new Set(goldens.map(({ path }) => path))];

const observeDocument = ($: ReturnType<typeof load>) => {
  const original = {
    html: digest($.html()),
    xml: digest($.xml()),
    text: digest($.text()),
  };
  $("body").append(
    "<table><tr><td>inserted &amp; text</table><noscript><p>fallback</p></noscript>",
  );
  return { ...original, mutated: digest($.html()) };
};

test("the goldens hold every used mode of each archived fixture, in fixture order", () => {
  expect(goldens.map(({ path, mode }) => ({ path, mode }))).toEqual(
    fixtures
      .filter(({ path }) => archivedPaths.includes(path))
      .flatMap(({ path }) =>
        loaderModes.map((mode) => ({ path, mode: mode.name })),
      ),
  );
});

// Captured with cheerio.load 1.2.0 before cutover. Input hashes also pin the corpus.
test.each(archivedPaths)(
  "string loader preserves fixture serialization and text in every used mode: %s",
  (path) => {
    const html =
      fixturesByPath.get(path) ?? panic(`Archived fixture ${path} is missing`);
    expect(
      loaderModes.map((mode) => ({
        path,
        mode: mode.name,
        input: digest(html),
        ...observeDocument(load(html, mode.options, mode.document)),
      })),
    ).toEqual(goldens.filter((golden) => golden.path === path));
  },
);

test.each(fixtures)(
  "the current fixture matches the original loader in every mode: $path",
  ({ path, html }) => {
    for (const mode of loaderModes) {
      expect(
        observeDocument(load(html, mode.options, mode.document)),
        `${path}: ${mode.name}`,
      ).toEqual(
        observeDocument(loadOriginal(html, mode.options, mode.document)),
      );
    }
  },
);
