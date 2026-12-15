import { expect, test } from "bun:test";

import {
  ancestorsOf,
  identifierKeyName,
  isKeyValueProperty,
  isObjectLiteralProperty,
  isSideEffectImport,
  parentMap,
  parseSource,
  staticPropertyName,
  Visitor,
  walk,
} from "./syntax-tree";
import type { Node } from "./syntax-tree";

test("classifies side-effect imports independently of syntax trivia", () => {
  for (const [text, expected] of [
    ['import "module";', true],
    ['import /* 注釈 */\n// registration\n"module";', true],
    ['import {} from "module";', false],
    ['import /* 注釈 */ {} from "module";', false],
    ['import value from "module";', false],
    ['import type { Value } from "module";', false],
  ] as const) {
    const parsed = parseSource("fixture.ts", text);
    const statement = parsed.program.body[0];
    expect(statement?.type).toBe("ImportDeclaration");
    if (statement?.type === "ImportDeclaration") {
      expect(isSideEffectImport(statement, parsed)).toBe(expected);
    }
  }
});

test("static property names retain computed-key semantics in objects and bindings", () => {
  const { program } = parseSource(
    "fixture.ts",
    'const { plain, [dynamic]: binding } = source; const object = { plain: 1, ["literal"]: 2, [`template`]: 3, [dynamic]: 4 };',
  );
  const names: (string | undefined)[] = [];
  walk(program, (node) => {
    if (node.type === "Property") {
      names.push(staticPropertyName(node));
    }
  });
  expect(names).toEqual([
    "plain",
    undefined,
    "plain",
    "literal",
    "template",
    undefined,
  ]);
});

test("walks in source order with ancestors and can skip a subtree", () => {
  const parsed = parseSource(
    "fixture.ts",
    "outer(inner(1), () => hidden(2));\nlast();\n",
  );
  const calls: string[] = [];
  walk(parsed.program, (node, ancestors) => {
    if (node.type === "ArrowFunctionExpression") {
      return "skip-children";
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      calls.push(
        `${node.callee.name}<${ancestors.map(({ type }) => type).join(">")}`,
      );
    }
    return undefined;
  });
  expect(calls).toEqual([
    "outer<Program>ExpressionStatement",
    "inner<Program>ExpressionStatement>CallExpression",
    "last<Program>ExpressionStatement",
  ]);
});

test("locates nodes by UTF-16 offset across non-ASCII lines", () => {
  const source = 'const ž = "čšř😀";\n\n  export const b = 1;\n';
  const parsed = parseSource("fixture.ts", source);
  const names: string[] = [];
  new Visitor({
    VariableDeclarator(node) {
      if (node.id.type === "Identifier") {
        names.push(node.id.name);
        expect(parsed.locate(node.id.start)).toEqual(
          node.id.name === "b"
            ? { column: 16, line: 3 }
            : { column: 7, line: 1 },
        );
      }
    },
  }).visit(parsed.program);
  expect(names).toEqual(["ž", "b"]);
  expect(parsed.locate(source.length)).toEqual({ column: 1, line: 4 });
});

test("counts every ECMAScript line terminator, CRLF once", () => {
  const source = "a;\rb;\r\nc;\u2028d;\u2029e;\nf;";
  const parsed = parseSource("terminators.ts", source);
  expect(
    ["a", "b", "c", "d", "e", "f"].map((name) =>
      parsed.locate(source.indexOf(name)),
    ),
  ).toEqual([1, 2, 3, 4, 5, 6].map((line) => ({ column: 1, line })));
  expect(parsed.locate(source.indexOf("\n"))).toEqual({ column: 4, line: 2 });
});

test("parses TypeScript-only syntax and keeps comments", () => {
  const parsed = parseSource(
    "fixture.tsx",
    "// lead\nconst t = { a: 'x' } satisfies object;\nexport const C = <div>{t.a}</div>; /* tail */\n",
  );
  expect(parsed.comments.map(({ value }) => value.trim())).toEqual([
    "lead",
    "tail",
  ]);
  expect(parsed.module.staticExports).toHaveLength(1);
});

test("tells object literal entries from destructuring entries", () => {
  const parsed = parseSource(
    "fixture.ts",
    "const { a, b: c = 1 } = { a: 1, b, d() {} };\n({ e } = f);\n",
  );
  const entries: string[] = [];
  walk(parsed.program, (node, ancestors) => {
    if (node.type === "Property" && node.key.type === "Identifier") {
      entries.push(
        `${node.key.name}:${isObjectLiteralProperty(node, ancestors.at(-1))}`,
      );
    }
    return undefined;
  });
  expect(entries).toEqual([
    "a:false",
    "b:false",
    "a:true",
    "b:true",
    "d:true",
    "e:false",
  ]);
});

test("refuses a file that does not parse", () => {
  expect(() => parseSource("broken.ts", "const = ;")).toThrow(
    "broken.ts does not parse",
  );
});

test("tells key: value entries from shorthands, methods, accessors and patterns", () => {
  const { program } = parseSource(
    "entries.ts",
    'const o = { a: 1, b, c() {}, get d() { return 1; }, ["e"]: 2, "f": 3 }; const { g: h } = o;',
  );
  const entries: [string | undefined, boolean][] = [];
  walk(program, (node, ancestors) => {
    if (node.type === "Property") {
      const keyValue = isKeyValueProperty(node, ancestors.at(-1));
      entries.push([keyValue ? identifierKeyName(node) : undefined, keyValue]);
    }
  });
  expect(entries).toEqual([
    ["a", true],
    [undefined, false],
    [undefined, false],
    [undefined, false],
    [undefined, true],
    [undefined, true],
    [undefined, false],
  ]);
});

test("climbs from a node to the root through one parent map", () => {
  const { program } = parseSource("climb.ts", "const f = () => g(1);");
  const parents = parentMap(program);
  let literal: Node | undefined;
  walk(program, (node) => {
    if (node.type === "Literal") {
      literal = node;
    }
  });
  if (literal === undefined) {
    throw new Error("the fixture holds a literal");
  }
  expect([...ancestorsOf(literal, parents)].map((node) => node.type)).toEqual([
    "CallExpression",
    "ArrowFunctionExpression",
    "VariableDeclarator",
    "VariableDeclaration",
    "Program",
  ]);
  expect([...ancestorsOf(program, parents)]).toEqual([]);
});
