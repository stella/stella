import { expect, test } from "bun:test";

import {
  BOE_MIN_DOCUMENT_DISALLOWS,
  parseBoeRobotsTxt,
  productTokenFromUserAgent,
} from "./es-tc-boe-robots";

const inventedDocumentRules = (count = BOE_MIN_DOCUMENT_DISALLOWS) =>
  Array.from(
    { length: count },
    (_, index) =>
      `Disallow: /diario_boe/txt.php?id=BOE-A-2099-${10_000 + index}`,
  ).join("\n");

test("matches BOE per-document txt.php, pdf, wildcard, end-anchor, Allow override and own agent group", () => {
  // All IDs below are invented (year 2099 / 2025 test IDs), never real blocked IDs.
  const base = [
    "User-agent: *",
    "Disallow: /diario_boe/xml.php?",
    "Disallow: /diario_boe/txt.php?id=BOE-T-2099-5323",
    "Disallow: /*BOE-A-2025-301$",
    "Disallow: /*BOE-A-2025-301.pdf",
    "Disallow: /*BOE-A-2025-302&",
    "Disallow: /*BOE-A-2099-11511$",
    "Allow: /diario_boe/txt.php?id=BOE-A-2099-11511",
    inventedDocumentRules(),
    "",
    "User-agent: OtherBot",
    "Disallow: /diario_boe/txt.php?id=BOE-A-2025-399",
    "",
  ].join("\n");
  const parsed = parseBoeRobotsTxt(base, { productToken: "stella-ingestion" });
  expect(parsed.isOk()).toBe(true);
  const policy = parsed.unwrap();
  expect(policy.allows("/diario_boe/txt.php?id=BOE-T-2099-5323")).toBe(false);
  expect(policy.allows("/diario_boe/txt.php?id=BOE-A-2025-301")).toBe(false);
  expect(policy.allows("/boe/dias/2025/07/14/pdfs/BOE-A-2025-301.pdf")).toBe(
    false,
  );
  expect(policy.allows("/diario_boe/txt.php?id=BOE-A-2025-302")).toBe(true);
  expect(policy.allows("/diario_boe/txt.php?id=BOE-A-2025-302&lang=es")).toBe(
    false,
  );
  expect(policy.allows("/diario_boe/txt.php?id=BOE-A-2099-11511")).toBe(true);
  expect(policy.allows("/diario_boe/txt.php?id=BOE-A-2025-399")).toBe(true);
  expect(policy.allows("/diario_boe/xml.php?id=BOE-A-2025-399")).toBe(false);
  expect(policy.allows("/datosabiertos/api/boe/sumario/20250714")).toBe(true);

  // RFC 9309 §2.2.1: a group naming our own agent overrides User-agent: *.
  const withOwnGroup = `${base}\nUser-agent: Stella-Ingestion\nDisallow: /\n`;
  const named = parseBoeRobotsTxt(withOwnGroup, {
    productToken: productTokenFromUserAgent(
      "stella-ingestion/1.0 (+https://github.com/stella/stella)",
    ),
  });
  expect(named.isOk()).toBe(true);
  expect(named.unwrap().allows("/diario_boe/txt.php?id=BOE-A-2025-399")).toBe(
    false,
  );
  expect(named.unwrap().allows("/datosabiertos/api/boe/sumario/20250714")).toBe(
    false,
  );
});

test("fails closed with explicit reason on empty, HTML, missing group, cut-off, floor or count drop", () => {
  const opts = { productToken: "stella-ingestion" };
  expect(parseBoeRobotsTxt("", opts).isErr()).toBe(true);
  expect(
    parseBoeRobotsTxt("<html><body>503</body></html>", opts),
  ).toMatchObject({
    error: { reason: "robots-html" },
  });
  expect(
    parseBoeRobotsTxt("<pre>User-agent: *\nDisallow: /</pre>", opts),
  ).toMatchObject({
    error: { reason: "robots-html" },
  });
  expect(
    parseBoeRobotsTxt(
      `User-agent: OtherBot\n${inventedDocumentRules()}\n`,
      opts,
    ),
  ).toMatchObject({
    error: { reason: "robots-no-applicable-group" },
  });
  expect(
    parseBoeRobotsTxt(
      `User-agent: *\n${inventedDocumentRules(BOE_MIN_DOCUMENT_DISALLOWS - 1)}\n`,
      opts,
    ),
  ).toMatchObject({
    error: { reason: "robots-below-document-floor" },
  });
  // Own-agent group with fewer document rules than the floor (and no blanket Disallow: /)
  // stops on purpose until a person inspects it.
  expect(
    parseBoeRobotsTxt(
      `User-agent: *\n${inventedDocumentRules()}\n\nUser-agent: stella-ingestion\nDisallow: /diario_boe/xml.php?\n`,
      opts,
    ),
  ).toMatchObject({
    error: { reason: "robots-below-document-floor" },
  });
  // Odd previousDocumentIds compares without rounding error: 1500 * 2 < 3001 fails, 1501 * 2 >= 3001 passes.
  expect(
    parseBoeRobotsTxt(`User-agent: *\n${inventedDocumentRules(1500)}\n`, {
      ...opts,
      previousDocumentIds: 3001,
    }),
  ).toMatchObject({
    error: { reason: "robots-document-count-drop" },
  });
  expect(
    parseBoeRobotsTxt(`User-agent: *\n${inventedDocumentRules(1501)}\n`, {
      ...opts,
      previousDocumentIds: 3001,
    }).isOk(),
  ).toBe(true);
  expect(
    parseBoeRobotsTxt(
      `User-agent: *\n${inventedDocumentRules()}\nDisall`,
      opts,
    ),
  ).toMatchObject({
    error: { reason: "robots-truncated-line" },
  });
  expect(
    parseBoeRobotsTxt(
      `User-agent: *\n${inventedDocumentRules()}\nDisallow: /${"a".repeat(2049)}\n`,
      opts,
    ),
  ).toMatchObject({
    error: { reason: "robots-rule-too-long" },
  });
  // A blanket Disallow: / is accepted as a valid refusal (blocks every path) and flags blanketDisallow.
  const blanket = parseBoeRobotsTxt(
    "User-agent: *\nDisallow: /\nDisallow: /diario_boe/txt.php?id=BOE-A-2099-90001\n",
    opts,
  );
  expect(blanket.isOk()).toBe(true);
  expect(blanket.unwrap().blanketDisallow).toBe(true);
  expect(blanket.unwrap().allows("/diario_boe/txt.php?id=BOE-A-2025-301")).toBe(
    false,
  );
});
