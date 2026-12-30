import { expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  IMAGE_PLACEHOLDER,
  persistedInlineArraySchema,
} from "@stll/legal-ast/inline";
import { assertProperty } from "@stll/property-testing";

import {
  parseEsTcBoeDetail as uncheckedParseEsTcBoeDetail,
  readBoeListing,
} from "./es-tc-boe";
import { BOE_HONORIFICS } from "./es-tc-boe-sentences";
import { guardParser } from "./parser-reader-guard";

const parseEsTcBoeDetail = guardParser(uncheckedParseEsTcBoeDetail);

const detail = (body: string) => `
  <h3 class="documento-tit">Pleno. Sentencia 77/2024, de 29 de febrero de 2024.</h3>
  <div class="metadatos"><dl><dt>Referencia:</dt><dd>BOE-A-2024-7123</dd></dl></div>
  <div id="textoxslt">${body}</div>
  <div id="analisis"><ul><li>Fecha de publicación: 18/03/2024</li></ul></div>`;

test("BOE retains every printed paragraph through the final separate opinion in source order", async () => {
  const block = fc.record({
    tag: fc.constantFrom("p", "h5", "div", "blockquote", "pre"),
    padding: fc.constantFrom("   ", "\t", "\n  \n\n ", "\r\n \t\r\n"),
    inline: fc.constantFrom("a", "span", "em", "strong"),
    alt: fc.constantFrom("", "Nota 1", "α"),
    title: fc.constantFrom("", "Título", "Año 2024"),
    word: fc.constantFrom(
      "razón",
      "¢",
      "ﬁrmado",
      "§ 7",
      "cuestión",
      "a\u00a0b",
      "🔎",
    ),
  });
  await assertProperty(
    "BOE retains every printed paragraph through the final separate opinion in source order",
    fc.property(fc.array(block, { minLength: 1, maxLength: 25 }), (blocks) => {
      const printed = blocks.map(
        ({ tag, inline, word, alt, title, padding }, i) => {
          const pad = tag === "pre" ? padding : "";
          return `<${tag}>${pad}${i}. <${inline}>${word}</${inline}><img alt="${alt}" title="${title}">&amp;ley<br>fin${pad}</${tag}>`;
        },
      );
      const body = `<p>FALLO</p><p class="centro_cursiva">Voto particular</p>${printed.join("")}<script>oculto</script>`;
      const parsed = parseEsTcBoeDetail(detail(body));
      expect(
        parsed?.documentAst.blocks.map((b) => b.plainText).join("\n\n"),
      ).toBe(parsed?.text);
      expect(parsed?.text).toBe(
        [
          "FALLO",
          "Voto particular",
          ...blocks.map(({ tag, word, alt, title, padding }, i) => {
            const label =
              [alt, title].filter(Boolean).join(" ") || IMAGE_PLACEHOLDER.text;
            const line = `${i}. ${word}${label}&ley`;
            return tag === "pre"
              ? `${padding}${line}\nfin${padding}`
              : `${line} fin`;
          }),
        ].join("\n\n"),
      );
    }),
  );
});

test("images without descriptions persist in paragraphs and table cells without replacing literal text", () => {
  const parsed = parseEsTcBoeDetail(
    detail(
      '<p><img src="/a.png"></p><table><tr><td>&#xfffc;<img></td></tr></table>',
    ),
  );
  const [paragraph, table] = parsed?.documentAst.blocks ?? [];
  const inlines =
    paragraph?.type === "paragraph" ? paragraph.inlines : undefined;
  expect(v.parse(persistedInlineArraySchema, inlines)).toEqual([
    IMAGE_PLACEHOLDER,
  ]);
  expect(table).toMatchObject({
    type: "table",
    rows: [
      [{ inlines: [{ type: "text", text: "\uFFFC" }, IMAGE_PLACEHOLDER] }],
    ],
  });
});

test("BOE separates the decision from publication metadata and later ECLI citations", () => {
  const page = detail(`<p>ECLI:ES:TC:2024:77</p>
    <p>Art. 14 CE y Ley Orgánica 2/1979</p><p>Véase ECLI:ES:TC:2022:43</p>`);
  expect(parseEsTcBoeDetail(page)).toMatchObject({
    kind: "sentencia",
    docket: "77/2024",
    decisionDate: "2024-02-29",
    ecli: "ECLI:ES:TC:2024:77",
    provisionCitations: [
      { type: "parsed", text: "Art. 14 CE" },
      { type: "parsed", text: "Ley Orgánica 2/1979" },
    ],
  });
  expect(
    parseEsTcBoeDetail(page.replace("29 de febrero", "30 de febrero"))
      ?.decisionDate,
  ).toBeNull();
  expect(
    parseEsTcBoeDetail(detail("<p>Véase ECLI:ES:TC:2022:43</p>"))?.ecli,
  ).toBeNull();
});

test("BOE corrections retain links to the preceding notice without assuming its identity", () => {
  const chain = ["BOE-T-2024-55", "BOE-A-2024-71", "BOE-A-2024-72"] as const;
  for (const [previous, id] of [
    [chain[0], chain[1]],
    [chain[1], chain[2]],
  ] as const) {
    const page = detail("<p>Donde dice doce debe decir trece.</p>")
      .replace("BOE-A-2024-7123", () => id)
      .replace("Pleno.", "Corrección de errores de la")
      .replace(
        "</ul>",
        () =>
          `<li><a href="/buscar/doc.php?id=${previous}">Corrige la corrección de errores</a></li></ul>`,
      );
    expect(parseEsTcBoeDetail(page)).toMatchObject({
      kind: "corrección de errores",
      id,
      decisionDate: null,
      docket: null,
      correctsBoeIds: [previous],
      referencedBoeIds: [previous],
    });
  }
});

test("only explicit correction targets in the body establish direction", () => {
  const page =
    detail(`<p>Corrige <a href="?id=BOE-A-2024-71">la sentencia</a>. Véase <a href="?id=BOE-A-2024-90">otra</a>.</p>
    <p>Corrección de errores de BOE-T-1981-4861; véase BOE-A-2024-91.</p>
    <p><a href="?id=BOE-A-2024-92">Antecedentes</a></p>`).replace(
      "Pleno.",
      "Corrección de errores de la",
    );
  const parsed = parseEsTcBoeDetail(page);
  expect(parsed?.correctsBoeIds).toEqual(["BOE-A-2024-71", "BOE-T-1981-4861"]);
  expect(parsed?.referencedBoeIds.toSorted()).toEqual([
    "BOE-A-2024-71",
    "BOE-A-2024-90",
    "BOE-A-2024-91",
    "BOE-A-2024-92",
    "BOE-T-1981-4861",
  ]);
  expect(parsed?.text).toContain("Corrige la sentencia. Véase otra.");
});

test("body-only correction clauses direct identified decisions and retain bare references", async () => {
  const targets = fc.uniqueArray(
    fc.record({
      id: fc.integer({ min: 1, max: 999 }).map((n) => `BOE-A-2024-${n}`),
      caption: fc.constantFrom(
        "",
        "la Sentencia 1/2024 ",
        "el Auto 2/2024 ",
        "la Declaración 3/2024 ",
      ),
      opening: fc.constantFrom("", "(", "(Ref. ", "Ref. "),
      separator: fc.constantFrom(" y ", ", ", " e ", " así como "),
      link: fc.constantFrom("printed", "linked", "both"),
    }),
    { minLength: 1, maxLength: 3, selector: ({ id }) => id },
  );
  await assertProperty(
    "body-only correction clauses direct identified decisions and retain bare references",
    fc.property(
      fc.constantFrom("Corrige", "Corrección de", "Corrección de errores de"),
      targets,
      fc.constantFrom(". ", "; ", "</p><p>", ", ", " y ", " "),
      fc.constantFrom(
        "véase BOE-T-1981-4861",
        "cf. BOE-T-1981-4861",
        "también BOE-T-1981-4861",
        'véase <a href="?id=BOE-T-1981-4861">Sentencia 3/2024</a>',
        '<a href="?id=BOE-T-1981-4861">véase también</a>',
        '<a href="?id=BOE-T-1981-4861">cf.</a>',
      ),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }),
      (label, items, boundary, incidental, wraps) => {
        const list = items
          .map(({ id, caption, opening, separator, link }, index) => {
            const prefix = index === 0 ? "" : separator;
            const printed = `${opening}${id}${opening.startsWith("(") ? ")" : ""}`;
            const title =
              link === "printed"
                ? caption
                : `<a href="?id=${id}">${caption || "Sentencia"}</a> `;
            return `${prefix}${title}${link === "linked" ? "" : printed}`;
          })
          .join("");
        let gap = 0;
        const body = `${label} ${list}${boundary}${incidental}.`.replaceAll(
          / (?!href=)/gu,
          () => (wraps[gap++ % wraps.length] ? "<br>" : " "),
        );
        const page = detail(`<p>${body}</p>`).replace(
          "Pleno.",
          "Corrección de errores de la",
        );
        const parsed = parseEsTcBoeDetail(page);
        expect(parsed?.correctsBoeIds).toEqual(
          items
            .filter(({ caption, link }) => link !== "printed" || caption !== "")
            .map(({ id }) => id),
        );
        for (const { id } of items) {
          expect(parsed?.referencedBoeIds).toContain(id);
        }
        expect(parsed?.referencedBoeIds).toContain("BOE-T-1981-4861");
      },
    ),
  );
});

test("a repeated linked id is one item and only an explicit label restarts a list", () => {
  const run =
    'Corrige <a href="?id=BOE-A-2024-71">Sentencia 1/2024</a> (Ref. BOE-A-2024-71) y Auto 2/2024 (BOE-A-2024-72); Sentencia 3/2024 (BOE-A-2024-73); Corrige Auto 4/2024 (BOE-A-2024-74)';
  for (const location of ["body", "analysis"]) {
    const page = detail(location === "body" ? `<p>${run}</p>` : "<p>Texto.</p>")
      .replace("Pleno.", "Corrección de errores de la")
      .replace("</ul>", () =>
        location === "analysis" ? `<li>${run}</li></ul>` : "</ul>",
      );
    const parsed = parseEsTcBoeDetail(page);
    expect(parsed?.correctsBoeIds).toEqual([
      "BOE-A-2024-71",
      "BOE-A-2024-72",
      "BOE-A-2024-74",
    ]);
    expect(parsed?.referencedBoeIds.toSorted()).toEqual([
      "BOE-A-2024-71",
      "BOE-A-2024-72",
      "BOE-A-2024-73",
      "BOE-A-2024-74",
    ]);
    if (location === "body") {
      expect(parsed?.text).toBe(run.replace(/<[^>]+>/gu, ""));
    }
  }
});

test("adjacent distinct ids cannot be coalesced by a common prefix", () => {
  const page = detail(
    '<p>Corrige <a href="?id=BOE-A-2024-71">Sentencia 1/2024</a> (Ref. BOE-A-2024-712) y Auto 2/2024 (BOE-A-2024-72)</p>',
  ).replace("Pleno.", "Corrección de errores de la");
  const parsed = parseEsTcBoeDetail(page);
  expect(parsed?.correctsBoeIds).toEqual(["BOE-A-2024-71"]);
  expect(parsed?.referencedBoeIds.toSorted()).toEqual([
    "BOE-A-2024-71",
    "BOE-A-2024-712",
    "BOE-A-2024-72",
  ]);
});

test("body and analysis correction runs stop at incidental text inside and outside anchors", () => {
  const targets = ["BOE-A-2024-71", "BOE-A-2024-72"];
  for (const stop of [
    '; véase <a href="?id=BOE-A-2024-90">Sentencia 4/2024</a>',
    ', véase <a href="?id=BOE-A-2024-90">BOE-A-2024-90</a>',
    ', <a href="?id=BOE-A-2024-90">véase también</a>',
    ' y <a href="?id=BOE-A-2024-90">cf.</a>',
    ', <a href="?id=BOE-A-2024-90">también</a>',
  ]) {
    const run = `Corrección de errores de<br><a href="?id=BOE-A-2024-71">Sentencia 3/2024</a> y <a href="?id=BOE-A-2024-72">Sentencia 4/2024</a>${stop} y BOE-A-2024-91`;
    for (const placement of ["body", "earlier", "later"]) {
      const row = `<li>${run}</li>`;
      const page = detail(
        placement === "body" ? `<p>${run}</p>` : "<p>Texto.</p>",
      )
        .replace("Pleno.", "Corrección de errores de la")
        .replace("</ul>", () =>
          placement === "body"
            ? "</ul>"
            : `</ul><ul class="${placement === "later" ? "refpost-panel" : ""}">${row}</ul>`,
        );
      const parsed = parseEsTcBoeDetail(page);
      expect(parsed?.correctsBoeIds).toEqual(
        placement === "later" ? [] : targets,
      );
      expect(parsed?.correctedByBoeIds).toEqual(
        placement === "later" ? targets : [],
      );
      expect(parsed?.referencedBoeIds.toSorted()).toEqual([
        ...targets,
        "BOE-A-2024-90",
        "BOE-A-2024-91",
      ]);
    }
  }
});

test("a correction mentioned in a decision title preserves its identity and never directs the law", () => {
  const title =
    "Sentencia 3/2024, de 29 de febrero de 2024, sobre la corrección de errores de la Ley 1/2023 (BOE-A-2023-10)";
  const page = detail(
    "<p>ECLI:ES:TC:2024:3</p><p>Corrige la Sentencia 1 (BOE-A-2024-71).</p>",
  )
    .replace("Pleno. Sentencia 77/2024, de 29 de febrero de 2024.", () => title)
    .replace(
      "</ul>",
      "<li>Corrección de errores de la Ley 1/2023 (BOE-A-2023-10)</li></ul>",
    );
  expect(parseEsTcBoeDetail(page)).toMatchObject({
    kind: "sentencia",
    docket: "3/2024",
    decisionDate: "2024-02-29",
    ecli: "ECLI:ES:TC:2024:3",
    correctsBoeIds: [],
    correctedByBoeIds: [],
    referencedBoeIds: ["BOE-A-2023-10", "BOE-A-2024-71"],
  });
  expect(readBoeListing({ id: "BOE-A-2024-7123", title })).toMatchObject({
    correctsBoeIds: [],
    referencedBoeIds: ["BOE-A-2023-10"],
  });
});

test("publication headings match the full phrase case-insensitively at the start", () => {
  for (const prefix of [
    "Corrección de errores",
    "corrección de errores",
    "Corrección de erratas",
    "corrección de erratas",
    "CORRECCIÓN de errores",
    "Corrección de Errores",
    "CORRECCIÓN DE ERRATAS",
  ]) {
    const title = `  ${prefix} de la Sentencia 3/2024 (BOE-A-2024-71), Ley 1/2023 (BOE-A-2023-10) y BOE-A-2024-72`;
    expect(readBoeListing({ id: "BOE-A-2024-7123", title })).toMatchObject({
      kind: "corrección de errores",
      docket: null,
      decisionDate: null,
      ecli: null,
      correctsBoeIds: ["BOE-A-2024-71"],
      referencedBoeIds: ["BOE-A-2024-71", "BOE-A-2023-10", "BOE-A-2024-72"],
    });
  }
  for (const prefix of ["Corrige", "Corrección de erroresx"]) {
    expect(
      readBoeListing({
        id: "BOE-A-2024-7123",
        title: `${prefix} de la Sentencia 3/2024`,
      }).kind,
    ).toBe("sentencia");
  }
});

test("a notice keeps law and bare BOE-A ids generic even beside confirmed targets", () => {
  const run =
    'Corrección de errores de la Sentencia 3/2024 (BOE-A-2024-71), BOE-A-2024-72 y la Ley Orgánica 1/2023 (<a href="?id=BOE-A-2023-10">texto</a>) y del Auto 5/2024 (BOE-A-2024-73)';
  for (const location of ["body", "title", "analysis"]) {
    const page = detail(location === "body" ? `<p>${run}</p>` : "<p>Texto.</p>")
      .replace("Pleno. Sentencia 77/2024, de 29 de febrero de 2024.", () =>
        location === "title" ? run : "Corrección de errores",
      )
      .replace("</ul>", () =>
        location === "analysis" ? `<li>${run}</li></ul>` : "</ul>",
      );
    const parsed = parseEsTcBoeDetail(page);
    expect(parsed?.correctsBoeIds).toEqual(["BOE-A-2024-71"]);
    expect(parsed?.referencedBoeIds.toSorted()).toEqual([
      "BOE-A-2023-10",
      "BOE-A-2024-71",
      "BOE-A-2024-72",
      "BOE-A-2024-73",
    ]);
  }
});

test("correction lists end before relative clauses even when another decision follows", async () => {
  const item = fc.record({
    caption: fc.constantFrom(
      "las Sentencias",
      "la Sentencia",
      "los Autos",
      "el Auto",
      "",
      "la Declaración",
    ),
    separator: fc.constantFrom(", ", " y ", " e ", " así como "),
    number: fc.constantFrom("", "número ", "núm. "),
    date: fc.constantFrom(
      "",
      ", de 13 de febrero",
      " de 2 de marzo de 2024",
      ", de 31 de enero de 2024",
    ),
    ref: fc.constantFrom("", "Ref. "),
    parentheses: fc.boolean(),
  });
  await assertProperty(
    "correction lists end before relative clauses even when another decision follows",
    fc.property(
      fc.constantFrom("de", "del", "en", "a", "al"),
      fc.array(item, { minLength: 2, maxLength: 5 }),
      fc.constantFrom(
        ", que cita",
        ", que modifica",
        " y menciona",
        ", véase",
        " así como también",
        ";",
        ".",
        " CF.",
      ),
      (preposition, items, marker) => {
        const targetId = (index: number) => `BOE-A-2024-${71 + index}`;
        const ids = items.map((_, index) => targetId(index));
        const list = items
          .map(
            ({ caption, separator, number, date, ref, parentheses }, index) => {
              const first =
                preposition === "del" || preposition === "al"
                  ? "Auto"
                  : caption || "las Sentencias";
              const kind = index === 0 ? first : caption;
              const reference = `${ref}${targetId(index)}`;
              return `${index === 0 ? "" : separator}${kind} ${number}${index + 1}/2024${date} ${parentheses ? `(${reference})` : reference}`;
            },
          )
          .join("");
        const title = `Corrección de Errores ${preposition} ${list}${marker} la Sentencia 20/2024 (BOE-A-2024-90) y el Auto 21/2024 (BOE-A-2024-91)`;
        const page = detail("<p>Texto.</p>").replace(
          "Pleno. Sentencia 77/2024, de 29 de febrero de 2024.",
          () => title,
        );
        const expected = {
          correctsBoeIds: ids,
          referencedBoeIds: [...ids, "BOE-A-2024-90", "BOE-A-2024-91"],
        };
        expect(readBoeListing({ id: "BOE-A-2024-7123", title })).toMatchObject(
          expected,
        );
        expect(parseEsTcBoeDetail(page)).toMatchObject(expected);
        const body = detail(`<p>${title}</p>`).replace(
          "Pleno.",
          "Corrección de errores de la",
        );
        expect(parseEsTcBoeDetail(body)).toMatchObject(expected);
      },
    ),
  );
});

test("body and analysis correction scopes end at a sentence boundary", () => {
  const run =
    'Corrección de errores de las Sentencias 1/2024 (BOE-A-2024-71) y <a href="?id=BOE-A-2024-72">2/2024.</a> Otra BOE-A-2024-90.';
  for (const location of ["body", "analysis"]) {
    const page = detail(location === "body" ? `<p>${run}</p>` : "<p>Texto.</p>")
      .replace("Pleno.", "Corrección de errores de la")
      .replace("</ul>", () =>
        location === "analysis" ? `<li>${run}</li></ul>` : "</ul>",
      );
    expect(parseEsTcBoeDetail(page)?.correctsBoeIds).toEqual([
      "BOE-A-2024-71",
      "BOE-A-2024-72",
    ]);
  }
});

test("the title alone can explicitly direct a correction", () => {
  for (const title of [
    "Corrección de errores de la corrección de erratas (BOE-A-2024-71)",
    'Corrección de errores de <a href="?id=BOE-A-2024-71">Sentencia 3/2024</a>',
    "Corrección de errores de la Sentencia 3/2024 (BOE-A-2024-71)",
    "Corrección de errores de la Sentencia 3/2024 (Ref. BOE-A-2024-71)",
  ]) {
    const page = detail("<p>Texto.</p>").replace(
      "Pleno. Sentencia 77/2024, de 29 de febrero de 2024.",
      () => `${title}, véase BOE-A-2024-90.`,
    );
    const parsed = parseEsTcBoeDetail(page);
    expect(parsed?.correctsBoeIds).toEqual(["BOE-A-2024-71"]);
    expect(parsed?.referencedBoeIds.toSorted()).toEqual([
      "BOE-A-2024-71",
      "BOE-A-2024-90",
    ]);
  }
});

test("each linked fragment belongs to its complete caption before the next target", () => {
  const variants = (id: string, caption: string) => {
    const words = caption.split(" ");
    return (
      [
        [0, 1],
        [0, 2],
        [1, 2],
        [2, 3],
        [0, 3],
      ] as const
    ).map(([start, end]) =>
      [
        ...words.slice(0, start),
        `<a href="?id=${id}">${words.slice(start, end).join(" ")}</a>`,
        ...words.slice(end),
      ].join(" "),
    );
  };
  for (const first of variants("BOE-A-2024-71", "la Sentencia 3/2024")) {
    for (const second of variants("BOE-A-2024-72", "el Auto 4/2024")) {
      const page = detail(`<p>Corrige ${first} y ${second}</p>`).replace(
        "Pleno.",
        "Corrección de errores de la",
      );
      expect(parseEsTcBoeDetail(page)).toMatchObject({
        text: "Corrige la Sentencia 3/2024 y el Auto 4/2024",
        correctsBoeIds: ["BOE-A-2024-71", "BOE-A-2024-72"],
      });
    }
  }
});

test("only different nonempty target sets conflict across the listing and detail", () => {
  const heading = (ids: string[]) =>
    `Corrección de errores de ${ids.map((id) => `la Sentencia 3/2024 (${id})`).join(" y ")}`;
  const ids = ["BOE-A-2024-71", "BOE-A-2024-72"];
  const page = detail("<p>Texto.</p>").replace(
    "Pleno. Sentencia 77/2024, de 29 de febrero de 2024.",
    () => heading(ids),
  );
  expect(
    parseEsTcBoeDetail(page, { listingTitle: heading(ids.toReversed()) })
      ?.correctsBoeIds,
  ).toEqual(ids);
  const noIds = "Corrección de errores de la Sentencia 3/2024";
  const withoutTargets = page.replace(heading(ids), () => noIds);
  for (const parsed of [
    parseEsTcBoeDetail(page, { listingTitle: noIds }),
    parseEsTcBoeDetail(withoutTargets, { listingTitle: heading(ids) }),
  ]) {
    expect(parsed?.correctsBoeIds).toEqual(ids);
    expect(parsed?.targetConflict).toBeUndefined();
  }
  for (const listingBoeIds of [ids.slice(0, 1), [...ids, "BOE-A-2024-73"]]) {
    expect(
      parseEsTcBoeDetail(page, { listingTitle: heading(listingBoeIds) }),
    ).toMatchObject({
      correctsBoeIds: [],
      targetConflict: {
        type: "target-conflict",
        listingBoeIds,
        detailBoeIds: ids,
      },
    });
  }
});

test("the article and decision number can be inside or outside the target anchor", () => {
  for (const [prefix, caption] of [
    ["", "la Sentencia 3/2024"],
    ["la ", "Sentencia 3/2024"],
    ["<em>la</em><br>", "Sentencia 3/2024"],
    ["la Sentencia ", "3/2024"],
    ["el ", "Auto 3/2024"],
  ] as const) {
    const run = `Corrección de errores de ${prefix}<a href="?id=BOE-A-2024-71">${caption}</a>, véase BOE-A-2024-90`;
    for (const location of ["body", "title", "analysis"]) {
      const page = detail(
        location === "body" ? `<p>${run}</p>` : "<p>Texto.</p>",
      )
        .replace("Pleno. Sentencia 77/2024, de 29 de febrero de 2024.", () =>
          location === "title" ? run : "Corrección de errores",
        )
        .replace("</ul>", () =>
          location === "analysis" ? `<li>${run}</li></ul>` : "</ul>",
        );
      expect(parseEsTcBoeDetail(page)?.correctsBoeIds).toEqual([
        "BOE-A-2024-71",
      ]);
    }
  }
});

test("linked captions keep list separators after their target ids", () => {
  for (const [inside, outside] of [
    [",", " y "],
    [",", " "],
    [", y", " "],
    [" y", " "],
    [" e", " "],
    [" así como", " "],
    ["<br>", "y "],
  ] as const) {
    const run = `Corrección de errores de <a href="?id=BOE-A-2024-71">la<br>Sentencia 3/2024${inside}</a>${outside}<a href="?id=BOE-A-2024-72">el Auto 4/2024,</a> que cita la Sentencia 5/2024 (BOE-A-2024-73)`;
    for (const location of ["body", "title", "analysis"]) {
      const page = detail(
        location === "body" ? `<p>${run}</p>` : "<p>Texto.</p>",
      )
        .replace("Pleno. Sentencia 77/2024, de 29 de febrero de 2024.", () =>
          location === "title" ? run : "Corrección de errores",
        )
        .replace("</ul>", () =>
          location === "analysis" ? `<li>${run}</li></ul>` : "</ul>",
        );
      const parsed = parseEsTcBoeDetail(page);
      expect(parsed?.correctsBoeIds).toEqual([
        "BOE-A-2024-71",
        "BOE-A-2024-72",
      ]);
      expect(parsed?.referencedBoeIds).toContain("BOE-A-2024-73");
    }
  }
});

test("titled correction runs have identical bounds in a body and an analysis row", () => {
  const run =
    "Corrección de errores de la Sentencia 1 (Ref. BOE-T-1981-4861), véase BOE-A-2024-90.";
  for (const location of ["body", "analysis"]) {
    const page = detail(location === "body" ? `<p>${run}</p>` : "<p>Texto.</p>")
      .replace("Pleno.", "Corrección de errores de la")
      .replace("</ul>", () =>
        location === "analysis" ? `<li>${run}</li></ul>` : "</ul>",
      );
    expect(parseEsTcBoeDetail(page)).toMatchObject({
      correctsBoeIds: ["BOE-T-1981-4861"],
      referencedBoeIds: ["BOE-T-1981-4861", "BOE-A-2024-90"],
    });
  }
});

test("BOE table descriptions remain in cell order as plain text", () => {
  const page = detail(
    '<table><tr><td>A<img alt="Nota 1" title="&lt;ley&gt;">B</td><td><img title="Fin"></td></tr></table>',
  );
  expect(parseEsTcBoeDetail(page)?.text).toBe("ANota 1 <ley>B\tFin");
});

test("BOE rejects missing decision text or missing identity", () => {
  expect(parseEsTcBoeDetail(detail(""))).toBeNull();
  expect(
    parseEsTcBoeDetail(detail("<p>Fallo</p>").replace("BOE-A-2024-7123", "")),
  ).toBeNull();
});

test("a notice with only a preformatted link retains its target and printed caption", () => {
  const page = detail(
    '<pre>Corrige <a href="?id=BOE-T-1981-42">Sentencia 1/1981</a></pre>',
  ).replace("Pleno.", "Corrección de errores de la");
  expect(parseEsTcBoeDetail(page)).toMatchObject({
    text: "Corrige Sentencia 1/1981",
    referencedBoeIds: ["BOE-T-1981-42"],
    correctsBoeIds: ["BOE-T-1981-42"],
    correctedByBoeIds: [],
  });
});

test("correction labels stop before the first complete BOE id", () => {
  const id = "BOE-A-2025-123";
  for (const row of [
    "Corrección de errores en BOE-A-2025-123",
    `CORRECCIÓN de errores en BOE (Ref. ${id})`,
    `Corrección de errores en <a href="?id=${id}">${id}</a>`,
  ]) {
    const page = detail("<p>Texto.</p>").replace(
      "</ul>",
      () => `</ul><div class="refpost-wrapper"><ul><li>${row}</li></ul></div>`,
    );
    for (const listing of [
      undefined,
      { listingTitle: "Corrección de errores de la Sentencia 1/2024" },
    ]) {
      expect(parseEsTcBoeDetail(page, listing)).toMatchObject({
        correctedByBoeIds: [id],
        referencedBoeIds: [id],
        correctsBoeIds: [],
      });
    }
  }
});

test("later notice labels carry only across consecutive wrapped references", () => {
  for (const separator of [", ", " y ", " e ", ", y "]) {
    for (const stop of [
      " así como ",
      ", véase ",
      " y también ",
      " en relación con ",
    ]) {
      const row = `Correcciones de errores en BOE (Ref. BOE-A-2025-123)${separator}(Ref. BOE-A-2025-124)${stop}(Ref. BOE-A-2025-125) y (Ref. BOE-A-2025-126)`;
      const page = detail("<p>Texto.</p>").replace(
        "</ul>",
        () => `</ul><ul class="refpost-panel"><li>${row}</li></ul>`,
      );
      for (const listing of [
        undefined,
        { listingTitle: "Corrección de errores de la Sentencia 1/2024" },
      ]) {
        expect(parseEsTcBoeDetail(page, listing)).toMatchObject({
          correctedByBoeIds: ["BOE-A-2025-123", "BOE-A-2025-124"],
          referencedBoeIds: [
            "BOE-A-2025-123",
            "BOE-A-2025-124",
            "BOE-A-2025-125",
            "BOE-A-2025-126",
          ],
          correctsBoeIds: [],
        });
      }
    }
  }
});

test("BOE retains a historical proceeding number and collapses duplicate correction tabs", () => {
  const page = detail("<p>SENTENCIA</p>")
    .replace(
      "Pleno. Sentencia 77/2024, de 29 de febrero de 2024.",
      "Sala Segunda. Recurso de amparo N.º 73/81. Sentencia de 26 de enero de 1981.",
    )
    .replace("BOE-A-2024-7123", "BOE-T-1981-4861")
    .replace(
      "</ul>",
      `<li>Fecha de disposición: 26/01/1981</li></ul>
  <div class="refpost-wrapper"><ul>
    <li>CORRECCIÓN de errores en BOE (Ref. BOE-T-1981-8666).</li>
    <li>CORRECCIÓN de errores en BOE (Ref. BOE-T-1981-8666).</li>
  </ul></div>`,
    );
  expect(parseEsTcBoeDetail(page)).toMatchObject({
    kind: "sentencia",
    docket: "73/81",
    decisionDate: "1981-01-26",
    correctedByBoeIds: ["BOE-T-1981-8666"],
    correctsBoeIds: [],
  });
});

test("BOE distinguishes the decisions corrected together from unrelated citations", () => {
  const page = detail("<p>Véase BOE-A-2024-111.</p>")
    .replace("BOE-A-2024-7123", "BOE-T-1981-8597")
    .replace(
      "Pleno. Sentencia 77/2024, de 29 de febrero de 2024.",
      "Corrección de erratas en el texto de las sentencias del Tribunal Constitucional.",
    )
    .replace(
      "</ul>",
      `<li>CORRECCIÓN de errores:<ul>
      <li>de la Sentencia 1/1981, de 26 de enero (Ref. BOE-T-1981-4521).</li>
      <li>de la Sentencia 5/1981, de 13 de febrero (Ref. BOE-T-1981-4525).</li>
    </ul></li></ul>`,
    );
  expect(parseEsTcBoeDetail(page)).toMatchObject({
    id: "BOE-T-1981-8597",
    kind: "corrección de errores",
    correctsBoeIds: ["BOE-T-1981-4521", "BOE-T-1981-4525"],
    referencedBoeIds: ["BOE-A-2024-111", "BOE-T-1981-4521", "BOE-T-1981-4525"],
  });
});

test("BOE title alone preserves decision type and date when an issue lacks HTML", () => {
  expect(
    readBoeListing({
      id: "BOE-A-2024-7123",
      title: "Pleno. Declaración 2/2024, de 1 de marzo de 2024.",
    }),
  ).toMatchObject({
    kind: "declaración",
    decisionDate: "2024-03-01",
    docket: "2/2024",
    ecli: null,
  });
});

test("BOE separates adjacent headings, paragraphs and unwrapped text at either edge", () => {
  const parsed = parseEsTcBoeDetail(
    detail(
      "Prólogo<h2>Ante<em>cedentes</em></h2><p>Primero</p><p class='centro_negrita'>Fundamentos jurídicos</p>Texto final",
    ),
  );
  expect(parsed?.documentAst.blocks.map((b) => [b.type, b.plainText])).toEqual([
    ["paragraph", "Prólogo"],
    ["heading", "Antecedentes"],
    ["paragraph", "Primero"],
    ["heading", "Fundamentos jurídicos"],
    ["paragraph", "Texto final"],
  ]);
  expect(parsed?.documentAst.blocks[1]).toMatchObject({
    level: 2,
    role: "section-heading",
  });
});

test("BOE keeps table headers, spans, captions and embedded lines in reading order", () => {
  const parsed = parseEsTcBoeDetail(
    detail(
      `<p>Inicio</p><table><caption>Consignación</caption>
    <thead><tr><th colspan="2">Cuantías</th></tr></thead>
    <tbody><tr><th rowspan="2">Total</th><td>12<br>euros</td></tr>
    <tr><td>13</td></tr></tbody></table><p>Fallo</p>`,
    ),
  );
  expect(parsed?.documentAst.blocks[2]).toMatchObject({
    type: "table",
    rows: [
      [{ header: true, colSpan: 2, plainText: "Cuantías" }],
      [
        { header: true, rowSpan: 2, plainText: "Total" },
        { plainText: "12\neuros" },
      ],
      [{ plainText: "13" }],
    ],
  });
  expect(parsed?.text).toBe(
    "Inicio\n\nConsignación\n\nCuantías\nTotal\t12\neuros\n13\n\nFallo",
  );
});

const signed = (...names: string[]) =>
  `<p>Madrid, a uno de marzo.–${names.join(".–")}.–Firmado y rubricado.</p>`;

test("consecutive votes retain their own blocks even without the first signature", () => {
  const parsed = parseEsTcBoeDetail(
    detail(`<p>Se publicó un voto particular.</p>
        <p class="centro_cursiva">Voto particular del magistrado don Julio Lago.</p>
        <p>Discrepo.</p>
        <p>Voto particular que formula otra persona. Véase el fallo.</p>
        <p class="centro_cursiva">Voto particular discrepante que formula doña Alba Loma.</p>
        <p>Razones.</p><table><tr><td>12</td></tr></table>${signed("Alba Loma")}
        <p>Nota posterior.</p>`),
  );
  expect(parsed?.votes).toMatchObject([
    {
      headingBlockId: "b2",
      bodyBlockIds: ["b3", "b4"],
      authors: { type: "unknown" },
    },
    {
      headingBlockId: "b5",
      bodyBlockIds: ["b6", "b7", "b8"],
      authors: { type: "corroborated", names: ["Alba Loma"] },
    },
  ]);
});

test("plain prose cannot reassign majority paragraphs to a vote", () => {
  for (const prose of [
    "Voto particular que se cita aquí.",
    "Voto particular de don Julio Lago citado anteriormente.",
    "Voto particular que formula doña Alba Loma.",
    "Voto particular porque discrepo.",
    "Voto particular",
    "Voto particular de don.",
  ]) {
    const parsed = parseEsTcBoeDetail(
      detail(
        `<p>${prose}</p><p>Primero.</p>
       <p class="centro_cursiva">Voto particular concurrente. Motivos adicionales.</p>
       <p>Segundo.</p>`,
      ),
    );
    expect(parsed?.votes).toEqual([
      {
        role: "concurring",
        byline: "Voto particular concurrente. Motivos adicionales.",
        authors: { type: "unknown" },
        headingBlockId: "b3",
        bodyBlockIds: ["b4"],
      },
    ]);
    expect(parsed?.documentAst.blocks.at(0)?.type).toBe("paragraph");
    expect(parsed?.documentAst.blocks.at(1)).not.toHaveProperty("role");
  }
});

test("only BOE vote markup opens an opinion", () => {
  const page = detail(`<h2>Voto particular de don Julio Lago.</h2>
    <p>Texto.</p><p class="centro_cursiva">Voto particular</p><p>Razones.</p>`);
  expect(parseEsTcBoeDetail(page)?.votes).toMatchObject([
    { headingBlockId: "b3", bodyBlockIds: ["b4"] },
  ]);
});

test("each vote retains its printed heading and only its own body and signatories", () => {
  const first =
    "Voto particular discrepante que formula la magistrada doña Elvira Castañal del Fresno a\u00a0la sentencia en el recurso de don Rafael de Soto.";
  const second =
    "Voto particular de carácter discrepante que formulan los magistrados don Julián Loma Linar y doña Inés Arroyo Montalvo al auto";
  const parsed = parseEsTcBoeDetail(
    detail(`<p>FALLO</p>
    <p class="centro_cursiva">${first}</p>
    <p>Discrepo de la mayoría.</p>${signed("Elvira Castañal del Fresno", "Rafael de Soto")}
    <p class="centro_cursiva">${second}</p><p>Constan las siguientes cifras.</p>
    <table><tr><td>15</td></tr></table>${signed("Julián Loma Linar", "Inés Arroyo Montalvo")}`),
  );
  expect(parsed?.votes).toEqual([
    {
      role: "dissent",
      byline: first,
      authors: { type: "corroborated", names: ["Elvira Castañal del Fresno"] },
      headingBlockId: "b2",
      bodyBlockIds: ["b3", "b4"],
    },
    {
      role: "dissent",
      byline: second,
      authors: {
        type: "corroborated",
        names: ["Julián Loma Linar", "Inés Arroyo Montalvo"],
      },
      headingBlockId: "b5",
      bodyBlockIds: ["b6", "b7", "b8"],
    },
  ]);
  expect(
    parsed?.documentAst.blocks
      .filter((b) => b.type === "paragraph" && b.role === "dissent")
      .map((b) => b.id),
  ).toEqual(["b3", "b4", "b6", "b8"]);
});

test("a signature without a named byline leaves the author unknown", () => {
  const parsed = parseEsTcBoeDetail(
    detail(`<p class="centro_redonda">EN NOMBRE DEL REY</p>
    <p class="centro_redonda">I. ANTECEDENTES</p>
    <p class="centro_redonda">FALLO</p>
    <p class="centro_cursiva">Voto particular</p><p>Razones.</p>${signed("Elvira Castañal del Fresno")}`),
  );
  expect(
    parsed?.documentAst.blocks.slice(0, 3).map((block) => block.type),
  ).toEqual(["paragraph", "heading", "heading"]);
  expect(parsed?.votes).toEqual([
    {
      role: "unknown",
      byline: "Voto particular",
      authors: { type: "unknown" },
      headingBlockId: "b4",
      bodyBlockIds: ["b5", "b6"],
    },
  ]);
});

test("a joinder without a case description corroborates both complete names", () => {
  const byline =
    "Voto particular que formula doña Alba Loma, al que se adhiere don Julio Lago.";
  const read = (closing: string) =>
    parseEsTcBoeDetail(
      detail(
        `<p class="centro_cursiva">${byline}</p><p>Discrepo.</p>${closing}`,
      ),
    )?.votes.at(0);
  expect(read(signed("Alba Loma", "Julio Lago"))?.authors).toEqual({
    type: "corroborated",
    names: ["Alba Loma", "Julio Lago"],
  });
  for (const closing of [
    "",
    "<p>Madrid.–X.–Firmado y rubricado.</p>",
    signed("Alba", "Julio LAGOZA"),
    signed("A. Loma"),
  ]) {
    expect(read(closing)).toMatchObject({
      byline,
      authors: { type: "unknown" },
    });
  }
});

test("initials alone cannot corroborate a printed name", () => {
  for (const name of ["X", "A. B.", "M.ª", "J. C."]) {
    const byline = `Voto particular de don ${name} al auto`;
    const parsed = parseEsTcBoeDetail(
      detail(`<p class="centro_cursiva">${byline}</p>${signed(name)}`),
    );
    expect(parsed?.votes.at(0)).toMatchObject({
      byline,
      authors: { type: "unknown" },
    });
  }
});

test("wrapped bylines retain every printed character and only corroborated names", async () => {
  const vote = fc.record({
    honorific: fc.constantFrom(
      "",
      "don ",
      "doña ",
      ...BOE_HONORIFICS.map((word) => `${word} `),
    ),
    name: fc.constantFrom(
      "Alba Loma",
      "A. Loma",
      "M.ª Loma",
      "J. C. Marín",
      "Álex del Prado",
      "Á. de la Vega",
    ),
    abbreviation: fc.constantFrom(
      ...BOE_HONORIFICS,
      "núm.",
      "apdo.",
      "Ref.",
      "párrs.",
      "art.",
      "FJ.",
    ),
    dash: fc.tuple(
      fc.constantFrom("", " ", "\u00a0"),
      fc.constantFrom("–", "—", "-"),
      fc.constantFrom("", " ", "\u00a0"),
    ),
    join: fc.boolean(),
    confirmed: fc.boolean(),
    style: fc.constantFrom("centro_cursiva", "otra centro_cursiva"),
  });
  await assertProperty(
    "wrapped bylines retain every printed character and only corroborated names",
    fc.property(
      vote,
      ({ honorific, name, abbreviation, join, confirmed, style, dash }) => {
        const prefix = `Voto particular que formula ${honorific}`;
        const target = ` en el recurso de amparo ${abbreviation} 7/2025`;
        const joinder = join ? ", al que se adhiere don Julio Lago" : "";
        const byline = `${prefix}${name}${target}${joinder}.`;
        const names = join ? [name, "Julio Lago"] : [name];
        const signature = (
          confirmed ? signed(...names) : signed("Luis Luna")
        ).replaceAll("–", () => dash.join(""));
        const words = byline.split(" ");
        for (let split = 1; split < words.length; split++) {
          const printed = `${words.slice(0, split).join(" ")}<br>${words.slice(split).join(" ")}`;
          const parsed = parseEsTcBoeDetail(
            detail(
              `<p class="${style}">${printed}</p><p>Discrepo.</p>${signature}`,
            ),
          );
          const result = parsed?.votes.at(0);
          expect(result).toMatchObject({
            byline,
            headingBlockId: "b1",
            bodyBlockIds: ["b2", "b3"],
          });
          expect(result?.authors.type).toBe(
            confirmed ? "corroborated" : "unknown",
          );
          if (result?.authors.type === "corroborated") {
            expect([...result.authors.names]).toEqual(names);
          }
          expect(
            parsed?.documentAst.blocks.map(({ plainText }) => plainText),
          ).toEqual([byline, "Discrepo.", signature.slice(3, -4)]);
        }
      },
    ),
  );
});

test("a signature split across short trailing paragraphs belongs to one vote", () => {
  for (const lines of [
    ["Madrid.—Alba Loma.—", "Firmado y rubricado."],
    ["Madrid.—", "Alba Loma.—", "Firmado y rubricado."],
    ["Madrid.—Alba", "Loma.—Firmado", "y rubricado."],
  ]) {
    const signature = lines.map((line) => `<p>${line}</p>`).join("");
    const parsed = parseEsTcBoeDetail(
      detail(
        `<p class="centro_cursiva">Voto particular de doña Alba Loma.</p><p>Razones.</p>${signature}<p>Nota.</p>`,
      ),
    );
    expect(parsed?.votes).toMatchObject([
      {
        authors: { type: "corroborated", names: ["Alba Loma"] },
        bodyBlockIds: ["b2", ...lines.map((_, index) => `b${index + 3}`)],
      },
    ]);
  }
});

test("a signature closes the vote before later notes, tables and opinions", () => {
  for (const [heading, role, paragraphRole] of [
    ["Voto particular", "unknown", undefined],
    ["Voto particular concurrente y discrepante", "unknown", undefined],
    ["Voto particular de carácter concurrente", "concurring", "argumentation"],
    ["Voto particular discrepante", "dissent", "dissent"],
    ["Voto particular, concurrente", "concurring", "argumentation"],
    ["Voto particular concurrente", "concurring", "argumentation"],
  ] as const) {
    for (const signature of [
      signed("Alba Loma"),
      "<p>Firmado y rubricado.</p>",
    ]) {
      const byline = `${heading} de doña Alba Loma.`;
      const parsed = parseEsTcBoeDetail(
        detail(`<p class="centro_cursiva">${byline}</p><p>Razones.</p>
        <table><tr><td>12</td></tr></table>${signature}
        <p>Nota editorial.</p><h2>Anexo</h2>
        <table><caption>Datos</caption><tr><td>13</td></tr></table>
        <p class="centro_cursiva">Voto particular de don Julio Lago.</p><p>Discrepo.</p>${signed("Julio Lago")}`),
      );
      expect(parsed?.votes).toMatchObject([
        {
          role,
          byline,
          headingBlockId: "b1",
          bodyBlockIds: ["b2", "b3", "b4"],
        },
        { role: "unknown", headingBlockId: "b9", bodyBlockIds: ["b10", "b11"] },
      ]);
      const blocks = parsed?.documentAst.blocks ?? [];
      for (const index of [1, 3]) {
        const block = blocks.at(index);
        expect(block?.type).toBe("paragraph");
        if (block?.type === "paragraph") {
          expect(block.role).toBe(paragraphRole);
        }
      }
      expect(blocks.at(4)?.plainText).toBe("Nota editorial.");
      expect(blocks.at(4)).not.toHaveProperty("role");
      expect(blocks.at(6)).not.toHaveProperty("role");
      expect(blocks.at(7)?.type).toBe("table");
    }
  }
});

test("BOE abbreviated STC, ATC, DTC and bare-number titles preserve type, docket and date", () => {
  for (const { title, kind, docket, decisionDate } of [
    {
      title:
        "Sala Segunda. STC 224/1999, de 13 de diciembre de 1999. Recurso de amparo 892/1995.",
      kind: "sentencia",
      docket: "224/1999",
      decisionDate: "1999-12-13",
    },
    {
      title:
        "Pleno. ATC 22/2025, de 11 de febrero de 2025. Recurso de inconstitucionalidad 100-2025.",
      kind: "auto",
      docket: "22/2025",
      decisionDate: "2025-02-11",
    },
    {
      title:
        "Pleno. DTC 1/2004, de 13 de diciembre de 2004. Requerimiento 6603-2004.",
      kind: "declaración",
      docket: "1/2004",
      decisionDate: "2004-12-13",
    },
    {
      title:
        "Sala Segunda. Sentencia 205, de 11 de diciembre de 1989. Recurso de amparo 1.784/1988.",
      kind: "sentencia",
      docket: "205/1989",
      decisionDate: "1989-12-11",
    },
    {
      title:
        "Sala Primera. Recurso de amparo número 786/1983 y 787/1983, acumulados. Sentencia número 127/1984, de 26 de diciembre.",
      kind: "sentencia",
      docket: "127/1984",
      decisionDate: null,
    },
    {
      title:
        "Sala Primera. Sentencia número 127/1984, de 26 de diciembre. Contra Auto 45, de 3 de marzo de 1983, de la Audiencia Provincial.",
      kind: "sentencia",
      docket: "127/1984",
      decisionDate: null,
    },
    {
      title:
        "Sala Segunda. Sentencia 205, de 11 de diciembre. Contra la Ley 7/1985, de 2 de abril de 1985.",
      kind: "sentencia",
      docket: null,
      decisionDate: null,
    },
    {
      title:
        "Sala Segunda. Recurso de amparo 100/1988, de 3 de marzo de 1988. Sentencia 205, de 11 de diciembre de 1989.",
      kind: "sentencia",
      docket: "205/1989",
      decisionDate: "1989-12-11",
    },
    {
      title:
        "Pleno. Conflicto resuelto por STC 31/2010, de 28 de junio de 2010. Auto 5/2012, de 17 de enero de 2012.",
      kind: "auto",
      docket: "5/2012",
      decisionDate: "2012-01-17",
    },
    {
      title:
        "Sala Segunda. Recurso de amparo nº. 211/80. Sentencia de 16 de marzo de 1981.",
      kind: "sentencia",
      docket: "211/80",
      decisionDate: "1981-03-16",
    },
    {
      title:
        "Pleno. Sentencia 205 y 206, de 11 de diciembre de 1989. Contra Auto número 45/1983, de 3 de marzo de 1983.",
      kind: "sentencia",
      docket: null,
      decisionDate: "1989-12-11",
    },
    {
      title:
        "Sala Segunda. Sentencia 205, de 11 de diciembre. Recurso de amparo n.º 100/1988.",
      kind: "sentencia",
      docket: null,
      decisionDate: null,
    },
    {
      title:
        "Sala Segunda. Sentencia 205 de 11 de diciembre. Recurso de amparo n.º 100/1988.",
      kind: "sentencia",
      docket: null,
      decisionDate: null,
    },
    {
      title: "Sala Segunda. Sentencia 205. Recurso de amparo n.º 100/1988.",
      kind: "sentencia",
      docket: null,
      decisionDate: null,
    },
    {
      title:
        "Pleno. Corrección de errores de la Sentencia número 12/2020, de 2 de enero de 2020.",
      kind: "corrección de errores",
      docket: null,
      decisionDate: null,
    },
  ] as const) {
    const page = detail("<p>FALLO</p><p>Desestimar el recurso.</p>").replace(
      "Pleno. Sentencia 77/2024, de 29 de febrero de 2024.",
      () => title,
    );
    expect(parseEsTcBoeDetail(page)).toMatchObject({
      kind,
      docket,
      decisionDate,
    });
    expect(readBoeListing({ id: "BOE-A-2024-7123", title })).toMatchObject({
      kind,
      docket,
      decisionDate,
    });
  }
});

test("unknown or unreadable ruling number forms never borrow the appeal number, while unnumbered 1981 forms keep it", () => {
  const rulingNames = [
    ["Sentencia", "sentencia"],
    ["Auto", "auto"],
    ["Declaración", "declaración"],
    ["STC", "sentencia"],
    ["ATC", "auto"],
    ["DTC", "declaración"],
  ] as const;
  const numberForms = [
    "205",
    "205/89",
    "n.º 205",
    "nº 205",
    "núm. 205",
    "num 205",
    "No. 205",
    "CCV",
    "205 bis",
    "205-1989",
  ] as const;
  const suffixes = [
    { text: "", expectedDate: null },
    { text: ", de 11 de diciembre", expectedDate: null },
    { text: ", de 11 de diciembre de 1989", expectedDate: "1989-12-11" },
  ] as const;
  const appeal = "Recurso de amparo n.º 100/1988.";

  for (const [name, expectedKind] of rulingNames) {
    for (const form of numberForms) {
      for (const { text, expectedDate } of suffixes) {
        const clause = `${name} ${form}${text}.`;
        for (const title of [
          `Sala Segunda. ${clause} ${appeal}`,
          `Sala Segunda. ${appeal} ${clause}`,
        ]) {
          const listing = readBoeListing({ id: "BOE-T-1989-9999", title });
          expect(listing.kind).toBe(expectedKind);
          expect(listing.decisionDate).toBe(expectedDate);
          expect(listing.docket).not.toBe("100/1988");
          expect(listing.docket === null || listing.docket === "205/1989").toBe(
            true,
          );
        }
      }
    }
  }

  // Unnumbered 1981 form in both orders proves the ruling has no number and keeps the appeal number.
  for (const title of [
    "Sala Segunda. Recurso de amparo nº. 211/80. Sentencia de 16 de marzo de 1981.",
    "Sala Segunda. Sentencia de 16 de marzo de 1981. Recurso de amparo nº. 211/80.",
  ]) {
    expect(readBoeListing({ id: "BOE-T-1981-8592", title })).toMatchObject({
      kind: "sentencia",
      docket: "211/80",
      decisionDate: "1981-03-16",
    });
  }

  // First own ruling name wins over a later ruling sentence; colon chamber headings
  // and numbers printed after the date never borrow the appeal number.
  expect(
    readBoeListing({
      id: "BOE-T-1989-9991",
      title:
        "Sala Segunda. Sentencia 205. Auto de 4 de enero de 1989. Recurso de amparo n.º 100/1988.",
    }),
  ).toMatchObject({
    kind: "sentencia",
    docket: null,
    decisionDate: null,
  });
  expect(
    readBoeListing({
      id: "BOE-T-1989-9992",
      title: "Sala Segunda: Sentencia 205. Recurso de amparo n.º 100/1988.",
    }),
  ).toMatchObject({
    kind: "sentencia",
    docket: null,
    decisionDate: null,
  });
  const afterDate = readBoeListing({
    id: "BOE-T-1989-9993",
    title:
      "Sala Segunda. Sentencia de 11 de diciembre de 1989, núm. 205/1989. Recurso de amparo n.º 100/1988.",
  });
  expect(afterDate.kind).toBe("sentencia");
  expect(afterDate.decisionDate).toBe("1989-12-11");
  expect(afterDate.docket).not.toBe("100/1988");
  expect(afterDate.docket === null || afterDate.docket === "205/1989").toBe(
    true,
  );
});
