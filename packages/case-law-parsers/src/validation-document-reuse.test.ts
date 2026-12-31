import { Glob } from "bun";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  ecjDocumentRoot,
  parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml,
} from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import * as astValidation from "@stll/case-law-parsers/validate-ast";
import { load } from "@stll/html";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

// Spies created in a test stay attached if it fails before restoring them.
afterEach(() => {
  mock.restore();
});

const FIXTURES = PARSER_FIXTURES_DIR;
const decoder = new TextDecoder();

const gunzip = async (url: URL): Promise<string> =>
  decoder.decode(Bun.gunzipSync(await Bun.file(url).bytes()));

type ValidateAstArgs = Parameters<typeof astValidation.validateAst>;

type CapturedValidation = {
  source: ValidateAstArgs[0];
  blocks: ValidateAstArgs[1];
  options: ValidateAstArgs[2];
  documentHtml: string | undefined;
};

/**
 * The ECJ parser measures its parse with the tree it already loaded, to
 * choose between that parse and the stripped-text fallback. Capture what it
 * handed the oracle so a fresh load can be compared against the reused one.
 */
const captureValidation = <Result>(parse: () => Result) => {
  const calls: CapturedValidation[] = [];
  const validateAst = astValidation.validateAst;
  const validateSpy = spyOn(astValidation, "validateAst").mockImplementation(
    (...args: ValidateAstArgs) => {
      const [source, blocks, options] = args;
      calls.push({
        source,
        blocks,
        options,
        // validateAst mutates the supplied tree while extracting source text.
        // Preserve what the parser handed over, before validation starts.
        documentHtml: options?.document?.html(),
      });
      return validateAst(...args);
    },
  );

  try {
    const result = parse();
    expect(calls).toHaveLength(1);
    const call = calls.at(0);
    if (call === undefined) {
      throw new Error("parser did not measure its document");
    }
    return { result, call };
  } finally {
    validateSpy.mockRestore();
  }
};

const validationResultsMatch = (call: CapturedValidation): boolean => {
  if (call.documentHtml === undefined) {
    throw new Error("parser validation did not receive a parsed document");
  }
  const { document: _document, ...options } = call.options ?? {};
  const reused = astValidation.validateAst(call.source, call.blocks, {
    ...options,
    document: load(call.documentHtml),
  });
  const fresh = astValidation.validateAst(call.source, call.blocks, options);
  return Bun.deepEquals(reused, fresh);
};

const ECJ_FIXTURES = new URL("eu-ecj/", FIXTURES);

const captureEcjValidation = (html: string) =>
  captureValidation(() =>
    parseEcjDecisionHtml({
      caseNumber: "C-1/20",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      language: undefined,
      celex: "62020CJ0001",
      html,
    }),
  ).call;

describe("validation document reuse", () => {
  // The parser hands its tree over only where the decision is the whole body;
  // a decision inside a page is loaded afresh.
  test("an ECJ decision that is the whole body matches a fresh parse", () => {
    const call = captureEcjValidation(
      "<html><body><p>Judgment of the Court</p><p>The appeal is dismissed.</p></body></html>",
    );
    expect(call.documentHtml).toContain("The appeal is dismissed.");
    expect(validationResultsMatch(call)).toBeTrue();
  });

  test.each([...new Glob("*.html.gz").scanSync(fileURLToPath(ECJ_FIXTURES))])(
    "ECJ fixture %s matches a fresh parse where it is reused",
    async (name) => {
      const html = await gunzip(new URL(name, ECJ_FIXTURES));
      const call = captureEcjValidation(html);
      const isWholeBody = ecjDocumentRoot(load(html)).root.is("body");
      expect(call.documentHtml !== undefined).toBe(isWholeBody);
      if (isWholeBody) {
        expect(validationResultsMatch(call)).toBeTrue();
      }
    },
  );

  test("a mutated document measures differently from its source", () => {
    const secret = "never validate this replacement as the original";
    const xhtml =
      `<p><span style="font-size: 12px">PUBLIC HEADING</span><br/>` +
      `<span style="color: #000000; background-color: #000000; font-size: 12px">${secret}</span></p>`;
    const blocks: ValidateAstArgs[1] = [
      {
        id: "p1",
        anchorId: "p1",
        type: "paragraph",
        plainText: `PUBLIC HEADING ${secret}`,
        inlines: [{ type: "text", text: `PUBLIC HEADING ${secret}` }],
      },
    ];
    const mutated = load(xhtml);
    mutated("span").last().text("anonymizované");

    expect(
      astValidation.validateAst(xhtml, blocks, { document: mutated }),
    ).not.toEqual(astValidation.validateAst(xhtml, blocks));
  });

  test("rejects a caller that mutates its document before validation", () => {
    const sourceHtml = "<body><p>original source words</p></body>";
    const { call } = captureValidation(() => {
      const document = load(sourceHtml);
      document("p").text("replacement words");
      return astValidation.validateAst(
        sourceHtml,
        [
          {
            id: "mutation-paragraph",
            anchorId: "mutation-paragraph",
            type: "paragraph",
            plainText: "original source words",
            inlines: [{ type: "text", text: "original source words" }],
          },
        ],
        { document },
      );
    });

    expect(validationResultsMatch(call)).toBeFalse();
  });
});
