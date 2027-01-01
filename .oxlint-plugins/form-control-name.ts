// A form control needs a name a screen reader can say, and a label drawn next
// to a control needs to be tied to it. A placeholder is neither: it disappears
// with the first character and is announced as a hint.
//
// Flagged:
//   <Label>{t("common.name")}</Label>
//   <Input value={name} />
//   <SearchField placeholder={t("common.search")} />
//   <Field><Input /></Field>
// Allowed:
//   <Field><FieldLabel>…</FieldLabel><Input /></Field>
//   <Label>{t("common.name")}<Input /></Label>
//   <Label htmlFor={id}>…</Label> with <Input id={id} />
//   <Input aria-label={…} /> and <SelectTrigger aria-labelledby={…} />
//   <Label id={id} render={<span />}> with aria-labelledby={id} on its group
//
// The fix ties a Label to the control right after it when one of the two
// already carries a literal or stable local id. Which words name a control is for its author: a
// placeholder is often an example ("0.00"), so none is copied.
//
// Detection is single-file. A control that spreads its props may receive its
// name through them. An `id` this file makes (a literal, a template or `useId`) counts once
// a matching `htmlFor` uses it. React ids are specific to their hook call,
// including through aliases and templates. An `id` that comes from elsewhere,
// such as a prop, is taken to have its label there. A Field with a label is
// taken to hold one control.

import type { Context, Fixer, Plugin, Variable } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode } from "./utils.ts";
import {
  elementName,
  everyNode,
  getImportedName,
  getImportLocalName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isSingleAssignment,
  isUnshadowedGlobalIdentifier,
  memberPropertyName,
  NAMESPACE_IMPORT,
  repoRelativeFilename,
  resolveImport,
  resolveVariable,
  someNode,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "form-control-name";

/** What each module exports that a person fills in. */
const CONTROLS: Readonly<Record<string, readonly string[]>> = {
  "@/components/billing/matter-combobox": ["MatterCombobox"],
  "@/components/contact-picker": ["ContactPicker"],
  "@/components/secret-input": ["SecretInput"],
  "@/features/knowledge/playbook-editor/switch": ["Switch"],
  "@/components/workspaces/matter-combobox": ["MatterCombobox"],
  "@stll/ui/checkbox": ["Checkbox"],
  "@stll/ui/combobox": ["ComboboxInput"],
  "@stll/ui/inline-rename": ["InlineRenameInput"],
  "@stll/ui/input": ["Input"],
  "@stll/ui/input-group": ["InputGroupInput", "InputGroupTextarea"],
  "@stll/ui/number-input": ["NumberInput"],
  "@stll/ui/search-field": ["SearchField"],
  "@stll/ui/secret-input": ["SecretInput"],
  "@stll/ui/select": ["SelectTrigger"],
  "@stll/ui/switch": ["Switch"],
  "@stll/ui/textarea": ["Textarea"],
};
/** Also held by a label, though each already asks for its own name. */
const OTHER_CONTROLS: Readonly<Record<string, readonly string[]>> = {
  "@stll/ui/radio-group": ["Radio", "RadioGroup", "RadioGroupItem"],
  "@stll/ui/slider": ["Slider"],
};
const NATIVE_CONTROLS = ["input", "select", "textarea"];
/** `FieldLabel`, or a row built around it. */
const FIELD_LABEL = "FieldLabel";
const LEGEND = /<legend\b/u;
const LABELLED_BY = /^(?:aria-)?labelledby$/iu;

type Attributes = {
  spread: boolean;
  values: ReadonlyMap<string, AstNode>;
};

const attributesOf = (element: AstNode): Attributes => {
  const values = new Map<string, AstNode>();
  const opening = element.openingElement;
  if (!isAstNode(opening) || !Array.isArray(opening.attributes)) {
    return { spread: false, values };
  }
  let spread = false;
  for (const attribute of opening.attributes) {
    if (!isAstNode(attribute)) {
      continue;
    }
    if (attribute.type === "JSXSpreadAttribute") {
      spread = true;
    } else if (
      isAstNode(attribute.name) &&
      typeof attribute.name.name === "string"
    ) {
      values.set(attribute.name.name, attribute);
    }
  }
  return { spread, values };
};

const sourceOf = (source: string, node: unknown): string =>
  isAstNode(node) && Array.isArray(node.range)
    ? source.slice(node.range[0], node.range[1])
    : "";

const attributeExpression = (value: unknown) =>
  unwrapExpression(
    isAstNode(value) && value.type === "JSXExpressionContainer"
      ? value.expression
      : value,
  );

const hasName = (value: unknown) => {
  const name = attributeExpression(value);
  if (
    !name ||
    isIdentifier(name, "undefined") ||
    (name.type === "Literal" && typeof name.value !== "string")
  ) {
    return false;
  }
  return staticStringValue(name)?.trim() !== "";
};

/** `NumberInput` passes its input's own attributes through one prop. */
const hasInputName = (value: unknown) => {
  const props = attributeExpression(value);
  return (
    props?.type === "ObjectExpression" &&
    Array.isArray(props.properties) &&
    props.properties.some((property: unknown) => {
      if (!isAstNode(property) || property.type !== "Property") {
        return false;
      }
      const key = staticStringValue(property.key);
      return (
        (key === "aria-label" || key === "aria-labelledby") &&
        hasName(property.value)
      );
    })
  );
};

const isHidden = (values: Attributes["values"]) => {
  if (
    staticStringValue(attributeExpression(values.get("type")?.value)) ===
    "hidden"
  ) {
    return true;
  }
  const hidden = values.get("hidden");
  if (hidden === undefined) {
    return false;
  }
  const value = attributeExpression(hidden.value);
  return value?.type !== "Literal" || Boolean(value.value);
};

const isUseId = (context: Context, node: AstNode) => {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(node.callee);
  if (callee?.type !== "MemberExpression") {
    const hook = resolveImport(context, callee);
    return hook?.moduleId === "react" && hook.imported === "useId";
  }
  if (memberPropertyName(callee) !== "useId") {
    return false;
  }
  const base = resolveImport(context, callee.object);
  return (
    base?.moduleId === "react" &&
    (base.imported === "default" || base.imported === NAMESPACE_IMPORT)
  );
};

type IdPart =
  | string
  | { origin: "react" | "binding"; offset: number }
  | { origin: "opaque"; text: string }
  | { origin: "opaque"; offset: number };

const EFFECTFUL_EXPRESSIONS = new Set([
  "AssignmentExpression",
  "AwaitExpression",
  "CallExpression",
  "ImportExpression",
  "NewExpression",
  "TaggedTemplateExpression",
  "UpdateExpression",
  "YieldExpression",
]);

// Stable prop reads can match by spelling. Re-evaluating a call or update
// can change the value, even when it appears inside a member expression.
const opaqueIdPart = (context: Context, node: AstNode): IdPart =>
  someNode(node, (part) => EFFECTFUL_EXPRESSIONS.has(part.type))
    ? { origin: "opaque", offset: node.range[0] }
    : { origin: "opaque", text: sourceOf(context.sourceCode.text, node) };

// An alias captures its initializer's reads. A later assignment separates
// the two values even though both references resolve to the same binding.
const lastWriteBefore = (variable: Variable, node: AstNode) => {
  let offset = variable.identifiers.at(0)?.range[0] ?? node.range[0];
  for (const reference of variable.references) {
    const start = reference.identifier.range[0];
    if (start < node.range[0] && reference.isWrite()) {
      offset = Math.max(offset, start);
    }
  }
  return offset;
};

const nonStringId = (context: Context, node: AstNode) => {
  if (
    node.type === "Literal" &&
    (node.value === null ||
      typeof node.value === "boolean" ||
      typeof node.value === "number" ||
      typeof node.value === "bigint")
  ) {
    return String(node.value);
  }
  return isIdentifier(node, "undefined") &&
    isUnshadowedGlobalIdentifier(context, node)
    ? "undefined"
    : null;
};

const idBinding = (context: Context, node: AstNode) => {
  if (!isIdentifierReference(node)) {
    return null;
  }
  const variable = resolveVariable(context, node);
  const def = variable?.defs.at(0);
  if (!variable || !def) {
    return null;
  }
  const init = unwrapExpression(stableInitializer(variable));
  if (
    def.node.type === "VariableDeclarator" &&
    def.node.id.type === "Identifier" &&
    init &&
    (isUseId(context, init) ||
      isIdentifierReference(init) ||
      init.type === "TemplateLiteral" ||
      init.type === "Literal" ||
      (init.type === "BinaryExpression" && init.operator === "+"))
  ) {
    return { type: "initializer", value: init } as const;
  }
  return {
    type: "reference",
    offset: lastWriteBefore(variable, node),
  } as const;
};

// A shared budget bounds cycles and repeated interpolation of the same alias.
const MAX_ID_NODES = 64;
const idParts = (context: Context, value: unknown) => {
  const parts: IdPart[] = [];
  let remaining = MAX_ID_NODES;
  // Return whether the result is known to be a string. Only then does
  // binary + concatenate rather than perform arithmetic.
  const visit = (node: AstNode, mode: "attribute" | "string"): boolean => {
    remaining -= 1;
    if (remaining < 0) {
      return false;
    }
    const literal = staticStringValue(node);
    if (literal !== null) {
      parts.push(literal);
      return true;
    }
    const primitive = nonStringId(context, node);
    if (primitive !== null) {
      if (mode === "string") {
        parts.push(primitive);
      }
      return false;
    }
    if (isUseId(context, node)) {
      parts.push({ origin: "react", offset: node.range[0] });
      return true;
    }
    const binding = idBinding(context, node);
    if (binding) {
      if (binding.type === "initializer") {
        return visit(binding.value, mode);
      }
      parts.push({ origin: "binding", offset: binding.offset });
      return false;
    }
    if (node.type === "BinaryExpression" && node.operator === "+") {
      const left = unwrapExpression(node.left);
      const right = unwrapExpression(node.right);
      if (left && right) {
        const start = parts.length;
        const leftString = visit(left, "string");
        const rightString = visit(right, "string");
        if (leftString || rightString) {
          return true;
        }
        // Keep unknown sums opaque, so `"field-" + (1 + 2)` cannot match "field-12".
        parts.length = start;
      }
    }
    if (
      node.type === "TemplateLiteral" &&
      Array.isArray(node.quasis) &&
      Array.isArray(node.expressions)
    ) {
      for (const [index, quasi] of node.quasis.entries()) {
        const chunk = isAstNode(quasi) ? quasi.value : null;
        if (
          typeof chunk === "object" &&
          chunk !== null &&
          "cooked" in chunk &&
          typeof chunk.cooked === "string"
        ) {
          parts.push(chunk.cooked);
        }
        const expression = unwrapExpression(node.expressions.at(index));
        if (expression) {
          visit(expression, "string");
        }
        if (remaining < 0) {
          return false;
        }
      }
      return true;
    }
    parts.push(opaqueIdPart(context, node));
    return false;
  };
  const expression = attributeExpression(value);
  if (expression) {
    visit(expression, "attribute");
    if (remaining < 0) {
      return [opaqueIdPart(context, expression)];
    }
  }
  return parts;
};

// Only literal whitespace separates aria-labelledby tokens. A variable can
// stand for a whole id or for one segment of a larger template.
const idKeys = (parts: IdPart[], kind: "id" | "list") => {
  const keys: string[] = [];
  const token: IdPart[] = [];
  const flush = () => {
    if (token.length > 0) {
      keys.push(JSON.stringify(token));
      token.length = 0;
    }
  };
  for (const part of parts) {
    if (typeof part !== "string") {
      token.push(part);
      continue;
    }
    if (kind === "id" && /[\t\n\f\r ]/u.test(part)) {
      return [];
    }
    const chunks = kind === "list" ? part.split(/[\t\n\f\r ]+/u) : [part];
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0) {
        flush();
      }
      if (chunk !== "") {
        const last = token.at(-1);
        if (typeof last === "string") {
          token.pop();
          token.push(last + chunk);
        } else {
          token.push(chunk);
        }
      }
    }
  }
  flush();
  return keys;
};

/** A label that wraps whatever its caller hands it. */
const holdsChildren = (source: string, element: AstNode) =>
  someNode(
    element,
    (node) =>
      node.type === "JSXExpressionContainer" &&
      sourceOf(source, node.expression) === "children",
  );

const isBlankText = (node: unknown) =>
  isAstNode(node) &&
  node.type === "JSXText" &&
  typeof node.value === "string" &&
  node.value.trim() === "";

/** The element drawn right before (-1) or after (1) this one. */
const besideOf = (element: AstNode, step: -1 | 1): AstNode | null => {
  const siblings =
    isAstNode(element.parent) && Array.isArray(element.parent.children)
      ? element.parent.children.filter((child) => !isBlankText(child))
      : [];
  const index = siblings.indexOf(element) + step;
  const beside = index < 0 ? undefined : siblings.at(index);
  return isAstNode(beside) ? beside : null;
};

const addAttribute =
  (element: AstNode, name: string, value: string) => (fixer: Fixer) => {
    const opening = element.openingElement;
    const tag = isAstNode(opening) ? opening.name : null;
    return isAstNode(tag)
      ? fixer.insertTextAfter(tag, ` ${name}=${value}`)
      : null;
  };

const holds = (element: AstNode, matches: (name: string) => boolean) =>
  someNode(element, (node) => {
    const name = elementName(node);
    return name !== null && matches(name);
  });

/** Whether a `Label` stays a `<label>`; an `htmlFor` on anything else ties nothing. */
const drawsLabel = (values: Attributes["values"]): boolean => {
  const render = values.get("render")?.value;
  return (
    render === undefined ||
    (isAstNode(render) &&
      isAstNode(render.expression) &&
      elementName(render.expression) === "label")
  );
};

type NamedImport = { imported: string; local: string; module: string };

const namedImports = (program: AstNode): readonly NamedImport[] => {
  const imports: NamedImport[] = [];
  const body = Array.isArray(program.body) ? program.body : [];
  for (const statement of body) {
    if (
      !isAstNode(statement) ||
      statement.type !== "ImportDeclaration" ||
      !isAstNode(statement.source) ||
      typeof statement.source.value !== "string" ||
      !Array.isArray(statement.specifiers)
    ) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      const imported = getImportedName(specifier);
      const local = getImportLocalName(specifier);
      if (imported !== null && local !== null) {
        imports.push({ imported, local, module: statement.source.value });
      }
    }
  }
  return imports;
};

// A second read of a getter or call could produce a different id.
const canCopyId = (context: Context, value: unknown) => {
  if (
    !isAstNode(value) ||
    context.sourceCode
      .getAllComments()
      .some(
        (comment) =>
          comment.range[0] >= value.range[0] &&
          comment.range[1] <= value.range[1],
      )
  ) {
    return false;
  }
  const id = attributeExpression(value);
  const literal = staticStringValue(id);
  if (literal !== null) {
    return literal.trim() !== "";
  }
  if (!isIdentifierReference(id)) {
    return false;
  }
  const variable = resolveVariable(context, id);
  const definition = variable?.defs.at(0);
  return (
    variable?.defs.length === 1 &&
    (definition?.type === "Variable" || definition?.type === "Parameter") &&
    isSingleAssignment(variable)
  );
};

const createIdIndex = (context: Context) => {
  const tiedIds = new Map<string, number>();
  const occupied = new Map<string, number>();
  const firstSibling = new Map<AstNode, Map<string, number>>();
  const captionIds = new Set<string>();
  const keys = new Map<
    AstNode,
    { key: string; local: boolean; comparable: boolean }
  >();
  const describeId = (value: unknown) => {
    if (!isAstNode(value)) {
      return null;
    }
    const cached = keys.get(value);
    if (cached) {
      return cached;
    }
    const parts = idParts(context, value);
    const id = {
      key: idKeys(parts, "id").at(0) ?? "",
      local: parts.some((part) =>
        typeof part === "string" ? part !== "" : part.origin === "react",
      ),
      comparable: parts.every(
        (part) => typeof part === "string" || part.origin !== "opaque",
      ),
    };
    keys.set(value, id);
    return id;
  };

  return {
    clear() {
      for (const index of [tiedIds, occupied, firstSibling, captionIds, keys]) {
        index.clear();
      }
    },
    collect(program: AstNode) {
      for (const node of everyNode(program)) {
        if (node.type !== "JSXElement") {
          continue;
        }
        const { values, spread } = attributesOf(node);
        const id = describeId(values.get("id")?.value);
        if (id?.key) {
          occupied.set(id.key, (occupied.get(id.key) ?? 0) + 1);
          const parent = node.parent;
          if (
            !spread &&
            id.comparable &&
            isAstNode(parent) &&
            (parent.type === "JSXElement" || parent.type === "JSXFragment")
          ) {
            const siblings =
              firstSibling.get(parent) ?? new Map<string, number>();
            const first = siblings.get(id.key) ?? node.range[0];
            siblings.set(id.key, Math.min(first, node.range[0]));
            firstSibling.set(parent, siblings);
          }
        }
        const target = describeId(values.get("htmlFor")?.value);
        if (target?.key && drawsLabel(values)) {
          tiedIds.set(target.key, (tiedIds.get(target.key) ?? 0) + 1);
        }
        for (const [name, attribute] of values) {
          if (LABELLED_BY.test(name)) {
            for (const caption of idKeys(
              idParts(context, attribute.value),
              "list",
            )) {
              captionIds.add(caption);
            }
          }
        }
      }
    },
    isTied(element: AstNode, value: unknown) {
      const id = describeId(value);
      if (!id?.key) {
        return false;
      }
      if (!tiedIds.has(id.key)) {
        return !id.local;
      }
      // A label only names the first matching sibling. Other components
      // and mutually exclusive branches may never co-render.
      const first = isAstNode(element.parent)
        ? firstSibling.get(element.parent)?.get(id.key)
        : undefined;
      return first === undefined || first >= element.range[0];
    },
    isCaption(value: unknown) {
      const id = describeId(value);
      return id !== null && captionIds.has(id.key);
    },
    canCopy(value: unknown, destination: "id" | "htmlFor") {
      const id = describeId(value);
      if (!id?.key || !id.comparable || !canCopyId(context, value)) {
        return false;
      }
      return destination === "id"
        ? !occupied.has(id.key) && tiedIds.get(id.key) === 1
        : occupied.get(id.key) === 1;
    },
  };
};

const enforced = (context: Context, element: AstNode) =>
  guardEnforcesLine({
    file: repoRelativeFilename(context),
    guard: RULE_NAME,
    line: context.sourceCode.getLocFromIndex(element.range[0]).line,
  });

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        fixable: "code",
        messages: {
          unnamedControl:
            "{{control}} has no name to announce. Put it in a Field with a FieldLabel, or give it aria-label with the text already shown beside it. A placeholder is not a name.",
          looseLabel:
            "This label is tied to no control. Use FieldLabel in the control's Field, htmlFor with the control's id, or wrap the control.",
        },
      },
      createOnce(context) {
        const controls = new Set<string>();
        const holdable = new Set<string>();
        const labels = new Set<string>();
        const fields = new Set<string>();
        const ids = createIdIndex(context);
        const selects = new Set<string>();
        const collected = [controls, holdable, labels, fields, selects];
        const textOf = (node: unknown) =>
          sourceOf(context.sourceCode.text, node);
        const collectImports = (program: AstNode) => {
          for (const set of collected) {
            set.clear();
          }
          for (const native of NATIVE_CONTROLS) {
            holdable.add(native);
          }
          for (const { module, imported, local } of namedImports(program)) {
            if (CONTROLS[module]?.includes(imported)) {
              controls.add(local);
              holdable.add(local);
            }
            if (OTHER_CONTROLS[module]?.includes(imported)) {
              holdable.add(local);
            }
            if (module === "@stll/ui/select" && imported === "Select") {
              selects.add(local);
            }
            if (module === "@stll/ui/label" && imported === "Label") {
              labels.add(local);
            }
            if (module === "@stll/ui/field" && imported === "Field") {
              fields.add(local);
            }
          }
        };

        /** Whether markup above the control names it. */
        const namedFromAbove = (element: AstNode): boolean => {
          let current = isAstNode(element.parent) ? element.parent : null;
          while (current !== null) {
            const name = elementName(current);
            if (name === "label" || (name !== null && labels.has(name))) {
              return true;
            }
            // `Select` hands its id to the trigger.
            if (name !== null && selects.has(name)) {
              const selectId = attributesOf(current).values.get("id");
              if (ids.isTied(current, selectId?.value)) {
                return true;
              }
            }
            if (name !== null && fields.has(name)) {
              return holds(current, (part) => part.startsWith(FIELD_LABEL));
            }
            current = isAstNode(current.parent) ? current.parent : null;
          }
          return false;
        };

        const checkControl = (element: AstNode, control: string) => {
          const { spread, values } = attributesOf(element);
          if (
            spread ||
            hasName(values.get("aria-label")?.value) ||
            hasName(values.get("aria-labelledby")?.value) ||
            isHidden(values) ||
            hasInputName(values.get("inputProps")?.value) ||
            ids.isTied(element, values.get("id")?.value) ||
            namedFromAbove(element) ||
            !enforced(context, element)
          ) {
            return;
          }
          const label = besideOf(element, -1);
          const beside =
            label !== null && labels.has(elementName(label) ?? "")
              ? attributesOf(label)
              : null;
          const htmlFor =
            beside !== null && !beside.spread && drawsLabel(beside.values)
              ? beside.values.get("htmlFor")
              : undefined;
          context.report({
            node: element,
            messageId: "unnamedControl",
            data: { control },
            ...(htmlFor === undefined ||
            values.has("id") ||
            !ids.canCopy(htmlFor.value, "id")
              ? {}
              : { fix: addAttribute(element, "id", textOf(htmlFor.value)) }),
          });
        };

        const checkLabel = (element: AstNode) => {
          const { spread, values } = attributesOf(element);
          if (
            spread ||
            (values.has("htmlFor") && drawsLabel(values)) ||
            ids.isCaption(values.get("id")?.value) ||
            LEGEND.test(textOf(values.get("render")?.value)) ||
            holds(element, (part) => holdable.has(part)) ||
            holdsChildren(context.sourceCode.text, element) ||
            !enforced(context, element)
          ) {
            return;
          }
          const control = besideOf(element, 1);
          const beside =
            control !== null &&
            controls.has(elementName(control) ?? "") &&
            drawsLabel(values)
              ? attributesOf(control)
              : null;
          const id =
            beside && !beside.spread ? beside.values.get("id") : undefined;
          context.report({
            node: element,
            messageId: "looseLabel",
            ...(id === undefined || !ids.canCopy(id.value, "htmlFor")
              ? {}
              : { fix: addAttribute(element, "htmlFor", textOf(id.value)) }),
          });
        };

        return {
          after() {
            ids.clear();
          },
          Program(program) {
            if (!isAstNode(program)) {
              return;
            }
            collectImports(program);
            if (controls.size > 0 || labels.size > 0) {
              ids.collect(program);
            }
          },
          JSXElement(node) {
            if (!isAstNode(node)) {
              return;
            }
            const name = elementName(node);
            if (name === null) {
              return;
            }
            if (controls.has(name)) {
              checkControl(node, name);
            } else if (labels.has(name)) {
              checkLabel(node);
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
