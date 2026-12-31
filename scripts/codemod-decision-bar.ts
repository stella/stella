#!/usr/bin/env bun
// bun scripts/codemod-decision-bar.ts <file.tsx> ...
// Migrate direct pairs only. Conditional actions and mixed content need a
// person to choose which action leads in each state.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import {
  type JSXElement,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";

const attribute = (element: JSXElement, name: string) =>
  element.openingElement.attributes.find(
    (part) => part.type === "JSXAttribute" && part.name.name === name,
  );

const owners = new Map([
  ["DialogFooter", "dialog"],
  ["SheetFooter", "sheet"],
  ["AlertDialogFooter", "alert-dialog"],
]);

const renderButton = (element: JSXElement) => {
  const render = attribute(element, "render");
  const nested =
    render?.type === "JSXAttribute" &&
    render.value?.type === "JSXExpressionContainer"
      ? render.value.expression
      : undefined;
  return nested?.type === "JSXElement" ? nested : undefined;
};

const control = (element: JSXElement, close: string, source: string) => {
  const opening = element.openingElement;
  const name = source.slice(opening.name.start, opening.name.end);
  if (name !== "Button" && name !== close) {
    return null;
  }
  const button = name === "Button" ? element : renderButton(element);
  if (
    !button ||
    opening.attributes.some((part) => part.type === "JSXSpreadAttribute") ||
    button.openingElement.name.type !== "JSXIdentifier" ||
    button.openingElement.name.name !== "Button" ||
    button.openingElement.attributes.some(
      (part) => part.type === "JSXSpreadAttribute",
    )
  ) {
    return null;
  }
  const variant = attribute(button, "variant");
  const size = attribute(button, "size");
  if (
    (variant &&
      (variant.type !== "JSXAttribute" || variant.value?.type !== "Literal")) ||
    (size &&
      (size.type !== "JSXAttribute" ||
        size.value?.type !== "Literal" ||
        size.value.value.startsWith("icon")))
  ) {
    return null;
  }
  const value =
    variant?.type === "JSXAttribute" && variant.value?.type === "Literal"
      ? variant.value
      : undefined;
  const text =
    value?.value === "ghost"
      ? `${source.slice(element.start, value.start)}"outline"${source.slice(
          value.end,
          element.end,
        )}`
      : source.slice(element.start, element.end);
  return {
    text,
    destructive:
      name === "Button" && String(value?.value).startsWith("destructive"),
    close: name === close,
  };
};

const root = path.resolve(import.meta.dir, "..");

export const migrateDecisions = (file: string, source: string) => {
  const relative = repoRelativePath(root, path.resolve(file));
  const { program } = parseSource(file, source);
  const prefix = relative.startsWith("packages/ui/") ? "./" : "@stll/ui/";
  const imports = new Map<string, string>();
  let insert = 0;
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type"
    ) {
      continue;
    }
    for (const part of statement.specifiers) {
      if (
        part.type === "ImportSpecifier" &&
        part.importKind !== "type" &&
        part.imported.type === "Identifier" &&
        part.imported.name === part.local.name
      ) {
        imports.set(part.local.name, statement.source.value);
        if (part.local.name === "Button") {
          insert = statement.end;
        }
      }
    }
  }
  const module = `${prefix}decision-bar`;
  if (
    imports.get("Button") !== `${prefix}button` ||
    (source.includes("DecisionBar") && imports.get("DecisionBar") !== module)
  ) {
    return { output: source, changed: 0 };
  }
  const edits: { start: number; end: number; text: string }[] = [];
  walk(program, (node) => {
    if (node.type !== "JSXElement" || !node.closingElement) {
      return undefined;
    }
    const { name } = node.openingElement;
    const tag = source.slice(name.start, name.end);
    const owner = owners.get(tag);
    if (!owner || imports.get(tag) !== prefix + owner) {
      return undefined;
    }
    const children = node.children.filter(
      (child) => child.type !== "JSXText" || child.value.trim() !== "",
    );
    const [left, right] = children;
    if (
      children.length !== 2 ||
      left?.type !== "JSXElement" ||
      right?.type !== "JSXElement"
    ) {
      return undefined;
    }
    const close = tag.replace(/Footer$/u, "Close");
    const first = control(left, close, source);
    const last = control(right, close, source);
    if (
      !first ||
      !last ||
      ((first.close || last.close) && imports.get(close) !== prefix + owner)
    ) {
      return undefined;
    }
    if (
      !first.destructive &&
      !first.close &&
      !/"common\.(?:cancel|back)"/u.test(first.text)
    ) {
      return undefined;
    }
    const secondary = first.destructive ? "destructive" : "cancel";
    edits.push({
      start: left.start,
      end: right.end,
      text: `<DecisionBar footer ${secondary}={${first.text}} main={${last.text}} />`,
    });
    return "skip-children";
  });
  if (edits.length === 0) {
    return { output: source, changed: 0 };
  }
  let output = source;
  for (const edit of edits.toReversed()) {
    output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  }
  const result = imports.has("DecisionBar")
    ? output
    : `${output.slice(
        0,
        insert,
      )}\nimport { DecisionBar } from "${module}";${output.slice(insert)}`;
  return { output: result, changed: edits.length };
};

if (import.meta.main) {
  for (const file of process.argv.slice(2)) {
    const source = readFileSync(file, "utf-8");
    const { output, changed } = migrateDecisions(file, source);
    if (changed > 0) {
      writeFileSync(file, output);
    }
    console.log(
      `${file}: ${changed} ${changed === 1 ? "row" : "rows"} changed`,
    );
  }
}
