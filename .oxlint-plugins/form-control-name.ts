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
// already carries the id. Which words name a control is for its author: a
// placeholder is often an example ("0.00"), so none is copied.
//
// Detection is single-file. A control that spreads its props may receive its
// name through them. An `id` this file makes (a literal, a template or `useId`) counts once
// a `htmlFor` written the same way uses it; an `id` that comes from elsewhere,
// such as a prop, is taken to have its label there. A Field with a label is
// taken to hold one control.

import type { Fixer, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode } from "./utils.ts";
import {
  elementName,
  everyNode,
  getImportedName,
  getImportLocalName,
  isAstNode,
  isIdentifier,
  repoRelativeFilename,
} from "./utils.ts";

const GUARD = "form-control-name";

/** What each module exports that a person fills in. */
const CONTROLS: Readonly<Record<string, readonly string[]>> = {
  "@/components/billing/matter-combobox": ["MatterCombobox"],
  "@/components/contact-picker": ["ContactPicker"],
  "@/components/secret-input": ["SecretInput"],
  "@/components/switch": ["Switch"],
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
/** `NumberInput` passes its input's own attributes through one prop. */
const NAMED_INPUT_PROPS = /"aria-label(?:ledby)?"\s*:/u;
/** `FieldLabel`, or a row built around it. */
const FIELD_LABEL = /^FieldLabel/u;
const LEGEND = /<legend\b/u;
/** The ids in a normalised attribute, where `${…}` stands for an expression. */
const ID_TOKENS = /(?:\$\{[^}]*\}|\S)+/gu;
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

/** An id as a template would hold it, however the attribute writes it. */
const idIn = (source: string, value: unknown): string => {
  const id =
    isAstNode(value) && value.type === "JSXExpressionContainer"
      ? value.expression
      : value;
  if (!isAstNode(id)) {
    return "";
  }
  if (id.type === "Literal") {
    return typeof id.value === "string" ? id.value : "";
  }
  const text = sourceOf(source, id);
  return id.type === "TemplateLiteral" ? text.slice(1, -1) : `\${${text}}`;
};

/** A label that wraps whatever its caller hands it. */
const holdsChildren = (source: string, element: AstNode) =>
  everyNode(element).some(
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
  everyNode(element).some((node) => {
    const name = elementName(node);
    return name !== null && matches(name);
  });

/** The name a `const id = useId()` gives its id. */
const madeIdName = (node: AstNode): string | null =>
  node.type === "VariableDeclarator" &&
  isIdentifier(node.id) &&
  isAstNode(node.init) &&
  node.init.type === "CallExpression" &&
  isIdentifier(node.init.callee, "useId")
    ? node.id.name
    : null;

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

export default {
  meta: { name: GUARD },
  rules: {
    [GUARD]: {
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
        const madeIds = new Set<string>();
        const tiedIds = new Set<string>();
        const captionIds = new Set<string>();
        const selects = new Set<string>();
        const collected = [
          controls,
          holdable,
          labels,
          fields,
          madeIds,
          tiedIds,
        ].concat(captionIds, selects);

        const textOf = (node: unknown): string =>
          sourceOf(context.sourceCode.text, node);
        const idTextOf = (value: unknown) =>
          idIn(context.sourceCode.text, value);
        /** Whether something outside this file, or a `htmlFor` in it, has the id. */
        const idIsTied = (id: unknown) => {
          const text = idTextOf(id);
          return (
            text !== "" &&
            (tiedIds.has(text) ||
              !(
                // Text of its own beside or instead of an expression.
                text.replaceAll(/\$\{[^}]*\}/gu, "") !== "" ||
                [...madeIds].some((made) =>
                  new RegExp(`\\b${made}\\b`, "u").test(text),
                )
              ))
          );
        };
        const enforced = (element: AstNode) =>
          guardEnforcesLine({
            file: repoRelativeFilename(context),
            guard: GUARD,
            line: context.sourceCode.getLocFromIndex(element.range[0]).line,
          });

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

        const collectTiedIds = (program: AstNode) => {
          for (const node of everyNode(program)) {
            const made = madeIdName(node);
            if (made !== null) {
              madeIds.add(made);
            }
            const { values } = attributesOf(node);
            const tied = values.get("htmlFor");
            if (tied !== undefined) {
              tiedIds.add(idTextOf(tied.value));
            }
            for (const [name, attribute] of values) {
              if (LABELLED_BY.test(name)) {
                for (const [id] of idTextOf(attribute.value).matchAll(
                  ID_TOKENS,
                )) {
                  captionIds.add(id);
                }
              }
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
              if (idIsTied(selectId?.value)) {
                return true;
              }
            }
            if (name !== null && fields.has(name)) {
              return holds(current, (part) => FIELD_LABEL.test(part));
            }
            current = isAstNode(current.parent) ? current.parent : null;
          }
          return false;
        };

        const checkControl = (element: AstNode, control: string) => {
          const { spread, values } = attributesOf(element);
          const type = textOf(values.get("type")?.value);
          if (
            spread ||
            values.has("aria-label") ||
            values.has("aria-labelledby") ||
            type === '"hidden"' ||
            values.has("hidden") ||
            NAMED_INPUT_PROPS.test(textOf(values.get("inputProps")?.value)) ||
            idIsTied(values.get("id")?.value) ||
            namedFromAbove(element) ||
            !enforced(element)
          ) {
            return;
          }
          const label = besideOf(element, -1);
          const htmlFor =
            label !== null && labels.has(elementName(label) ?? "")
              ? attributesOf(label).values.get("htmlFor")
              : undefined;
          context.report({
            node: element,
            messageId: "unnamedControl",
            data: { control },
            ...(htmlFor === undefined || values.has("id")
              ? {}
              : { fix: addAttribute(element, "id", textOf(htmlFor.value)) }),
          });
        };

        const checkLabel = (element: AstNode) => {
          const { spread, values } = attributesOf(element);
          if (
            spread ||
            values.has("htmlFor") ||
            captionIds.has(idTextOf(values.get("id")?.value)) ||
            LEGEND.test(textOf(values.get("render")?.value)) ||
            holds(element, (part) => holdable.has(part)) ||
            holdsChildren(context.sourceCode.text, element) ||
            !enforced(element)
          ) {
            return;
          }
          const control = besideOf(element, 1);
          const id =
            control !== null && controls.has(elementName(control) ?? "")
              ? attributesOf(control).values.get("id")
              : undefined;
          context.report({
            node: element,
            messageId: "looseLabel",
            ...(id === undefined
              ? {}
              : { fix: addAttribute(element, "htmlFor", textOf(id.value)) }),
          });
        };

        return {
          Program(program) {
            if (!isAstNode(program)) {
              return;
            }
            collectImports(program);
            if (controls.size > 0 || labels.size > 0) {
              collectTiedIds(program);
            }
          },
          JSXElement(node) {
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
