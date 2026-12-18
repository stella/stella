// Flagged: a Form submits save.mutate() while an editable Input can
// change the draft that save.onSuccess clears or closes unconditionally.
// Allowed: BlockingForm, a pending-disabled field, or a revision-aware
// acknowledgement. Only local submit bodies and one layer of helpers are
// inspected. A separate component's state or a server action is opaque.
import { eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode, ScopeContext } from "./utils.ts";
import {
  everyNode,
  filenameForContext,
  getImportedName,
  getPropertyName,
  isAstNode,
  isIdentifierReference,
  isStringLiteral,
  isTestFile,
  jsxName,
  memberPropertyName,
  resolveImport,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-stale-form-reset";
const CONTROLS = new Set([
  "Input",
  "input",
  "Textarea",
  "textarea",
  "SecretInput",
]);
const SUBMIT = new Set(["onSubmit", "onFormSubmit", "action"]);
const COMPLETION = new Set(["onSuccess", "onSettled"]);

const isForm = (
  context: ScopeContext,
  name: ESTree.JSXOpeningElement["name"],
) => {
  if (name.type !== "JSXIdentifier") {
    return false;
  }
  const def = resolveVariable(context, name)?.defs.at(0);
  return (
    def?.type === "ImportBinding" &&
    getImportedName(def.node) === "Form" &&
    isAstNode(def.parent) &&
    isAstNode(def.parent.source) &&
    def.parent.source.value === "@stll/ui/form"
  );
};

const prop = (opening: AstNode, name: string): AstNode | null => {
  if (!Array.isArray(opening.attributes)) {
    return null;
  }
  for (const attr of opening.attributes) {
    if (
      isAstNode(attr) &&
      attr.type === "JSXAttribute" &&
      jsxName(attr.name) === name
    ) {
      if (!isAstNode(attr.value)) {
        return attr;
      }
      return attr.value.type === "JSXExpressionContainer"
        ? unwrapExpression(attr.value.expression)
        : attr.value;
    }
  }
  return null;
};

type AwaitedWrite = { calls: readonly AstNode[]; awaited: AstNode };

// A local React state flag can also bracket an awaited write. Match the
// actual setter binding, not a name like "saving" shared by another action.
const bracketsWrite = (
  context: ScopeContext,
  state: AstNode,
  { calls, awaited }: AwaitedWrite,
) => {
  if (!isIdentifierReference(state)) {
    return false;
  }
  const declaration = resolveVariable(context, state)?.defs.at(0)?.node;
  if (
    !isAstNode(declaration) ||
    !isAstNode(declaration.id) ||
    declaration.id.type !== "ArrayPattern" ||
    !Array.isArray(declaration.id.elements) ||
    !isAstNode(declaration.init) ||
    declaration.init.type !== "CallExpression"
  ) {
    return false;
  }
  const hook = declaration.init.callee;
  const [flag, setter] = declaration.id.elements;
  if (
    (isIdentifierReference(hook) ? hook.name : memberPropertyName(hook)) !==
      "useState" ||
    !isIdentifierReference(flag) ||
    flag.name !== state.name ||
    !isIdentifierReference(setter)
  ) {
    return false;
  }
  const binding = resolveVariable(context, setter);
  const changes = calls.filter(
    (call) =>
      binding !== null &&
      isIdentifierReference(call.callee) &&
      resolveVariable(context, call.callee) === binding,
  );
  const value = (call: AstNode | undefined) => {
    const arg = Array.isArray(call?.arguments)
      ? unwrapExpression(call.arguments.at(0))
      : null;
    return arg?.type === "Literal" ? arg.value : null;
  };
  return (
    value(changes.findLast((call) => call.range[1] < awaited.range[0])) ===
      true &&
    value(changes.find((call) => call.range[0] > awaited.range[1])) === false
  );
};

// A permission check, a sibling write, or a conjunct that can be false
// still permits editing while this particular write is pending.
const editableFields = (
  context: ScopeContext,
  fields: readonly AstNode[],
  { receiver, write }: { receiver: unknown; write?: AwaitedWrite },
) => {
  const target = unwrapExpression(receiver);
  const owner = isIdentifierReference(target)
    ? resolveVariable(context, target)
    : null;
  const locked = (node: AstNode | null): boolean => {
    if (node === null) {
      return false;
    }
    if (node.type === "JSXAttribute" || node.type === "Literal") {
      return node.type === "JSXAttribute" || node.value === true;
    }
    if (node.type === "LogicalExpression" && node.operator === "||") {
      return (
        locked(unwrapExpression(node.left)) ||
        locked(unwrapExpression(node.right))
      );
    }
    if (write && bracketsWrite(context, node, write)) {
      return true;
    }
    const object = unwrapExpression(node.object);
    return (
      owner !== null &&
      node.type === "MemberExpression" &&
      ["isPending", "pending"].includes(memberPropertyName(node) ?? "") &&
      isIdentifierReference(object) &&
      resolveVariable(context, object) === owner
    );
  };
  return fields.filter(
    (field) =>
      !locked(prop(field, "disabled")) && !locked(prop(field, "readOnly")),
  );
};

const local = (context: ScopeContext, value: unknown) => {
  const expression = unwrapExpression(value);
  if (!isIdentifierReference(expression)) {
    return expression;
  }
  const variable = resolveVariable(context, expression);
  if (!variable) {
    return null;
  }
  const declaration = variable.defs.at(0)?.node;
  if (isAstNode(declaration) && declaration.type === "FunctionDeclaration") {
    return declaration;
  }
  return unwrapExpression(stableInitializer(variable));
};

// A Promise executor may bridge mutate's callbacks to actual settlement.
// Only inspect calls in the submit handler's own execution scope.
const detachedMutation = (context: ScopeContext, handler: AstNode) => {
  const nodes = everyNode(handler.body);
  const nested = nodes.filter((node) =>
    [
      "ArrowFunctionExpression",
      "FunctionDeclaration",
      "FunctionExpression",
    ].includes(node.type),
  );
  return nodes.find((call) => {
    if (
      call.type !== "CallExpression" ||
      !isAstNode(call.callee) ||
      memberPropertyName(call.callee) !== "mutate" ||
      nested.some(
        (fn) => fn.range[0] <= call.range[0] && fn.range[1] >= call.range[1],
      )
    ) {
      return false;
    }
    const hook = local(context, call.callee.object);
    if (hook?.type !== "CallExpression") {
      return false;
    }
    const factory = resolveImportedExpressionForEnforcement(
      context,
      hook.callee,
    );
    if (
      factory &&
      !factory.source.startsWith("@/") &&
      !factory.source.startsWith(".") &&
      factory.source !== "@tanstack/react-query"
    ) {
      return false;
    }
    const name =
      factory?.imported ??
      getPropertyName(hook.callee) ??
      memberPropertyName(hook.callee);
    return name !== null && /^use(?:[A-Z]\w*)?Mutation$/u.test(name);
  });
};

// Only direct statements count. A conditional reset can be checking the
// submitted revision or the latest value, as can a functional setter.
const directCalls = (fn: AstNode | null) => {
  if (fn === null || !isAstNode(fn.body)) {
    return [];
  }
  const body = fn.body;
  if (body.type === "CallExpression") {
    return [body];
  }
  const calls: AstNode[] = [];
  if (Array.isArray(body.body)) {
    for (const stmt of body.body) {
      if (!isAstNode(stmt)) {
        continue;
      }
      const call = unwrapExpression(
        stmt.type === "ReturnStatement" ? stmt.argument : stmt.expression,
      );
      if (call?.type === "CallExpression") {
        calls.push(call);
      }
    }
  }
  return calls;
};

const clears = (
  context: ScopeContext,
  call: AstNode,
  fields: readonly AstNode[],
) => {
  const callee = unwrapExpression(call.callee);
  const arg = Array.isArray(call.arguments)
    ? unwrapExpression(call.arguments.at(0))
    : null;
  if (callee?.type === "MemberExpression") {
    return memberPropertyName(callee) === "reset" && arg === null;
  }
  if (!isIdentifierReference(callee)) {
    return false;
  }
  if (["close", "onClose", "handleClose", "reset"].includes(callee.name)) {
    return arg === null;
  }
  if (arg?.type !== "Literal") {
    return false;
  }
  if (
    arg.value === false &&
    ["setOpen", "setIsOpen", "onOpenChange", "setEditing"].includes(callee.name)
  ) {
    return true;
  }
  if (arg.value !== "" && arg.value !== null) {
    return false;
  }
  const binding = resolveVariable(context, callee);
  return (
    binding !== null &&
    fields.some((field) =>
      everyNode(prop(field, "onChange")).some(
        (node) =>
          node.type === "CallExpression" &&
          isIdentifierReference(node.callee) &&
          resolveVariable(context, node.callee) === binding,
      ),
    )
  );
};

const resetsAfterWrite = (
  context: ScopeContext,
  fn: AstNode,
  fields: readonly AstNode[],
) => {
  const descendants = everyNode(fn.body);
  const calls = directCalls(fn);
  for (const awaited of descendants) {
    if (awaited.type !== "AwaitExpression") {
      continue;
    }
    for (const write of everyNode(awaited.argument)) {
      if (
        write.type !== "CallExpression" ||
        !isAstNode(write.callee) ||
        !["run", "mutateAsync"].includes(memberPropertyName(write.callee) ?? "")
      ) {
        continue;
      }
      const editable = editableFields(context, fields, {
        receiver: write.callee.object,
        write: { calls, awaited },
      });
      if (editable.length === 0) {
        continue;
      }
      const reset = calls.find(
        (call) =>
          call.range[0] > awaited.range[1] && clears(context, call, editable),
      );
      if (reset) {
        return reset;
      }
    }
  }
  for (const node of descendants) {
    if (
      node.type !== "CallExpression" ||
      !isAstNode(node.callee) ||
      memberPropertyName(node.callee) !== "mutate"
    ) {
      continue;
    }
    const editable = editableFields(context, fields, {
      receiver: node.callee.object,
    });
    if (editable.length === 0) {
      continue;
    }
    const mutation = local(context, node.callee.object);
    const options = [
      ...(Array.isArray(node.arguments) ? node.arguments.slice(1) : []),
      ...(mutation?.type === "CallExpression" &&
      Array.isArray(mutation.arguments)
        ? mutation.arguments
        : []),
    ];
    for (const option of options) {
      if (!isAstNode(option) || !Array.isArray(option.properties)) {
        continue;
      }
      for (const entry of option.properties) {
        if (
          !isAstNode(entry) ||
          !COMPLETION.has(getPropertyName(entry.key) ?? "")
        ) {
          continue;
        }
        const reset = directCalls(local(context, entry.value)).find((call) =>
          clears(context, call, editable),
        );
        if (reset) {
          return reset;
        }
      }
    }
  }
  return null;
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          detached:
            "schemaFormOptions must wait for the write. Use await mutation.mutateAsync(...) so refusal propagates and pending controls remain locked.",
          stale:
            "This submit can clear a newer draft. Use BlockingForm for a short write, disable the editable fields while pending, or acknowledge only the submitted revision.",
        },
      },
      createOnce(context) {
        const touched = (site: Pick<AstNode, "range">) => {
          const first = context.sourceCode.getLocFromIndex(site.range[0]).line;
          const last = context.sourceCode.getLocFromIndex(site.range[1]).line;
          for (let line = first; line <= last; line++) {
            if (
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line,
              })
            ) {
              return true;
            }
          }
          return false;
        };
        let checkSchema = false;
        return {
          before() {
            const file = filenameForContext(context);
            const source = context.sourceCode.text;
            checkSchema =
              source.includes("schemaFormOptions") && source.includes("mutate");
            return (
              !isTestFile(file) &&
              ((file.endsWith(".tsx") && source.includes("@stll/ui/form")) ||
                (checkSchema && /\.tsx?$/u.test(file)))
            );
          },
          CallExpression(node) {
            if (!checkSchema) {
              return;
            }
            const helper = resolveImport(context, node.callee);
            if (
              helper?.imported !== "schemaFormOptions" ||
              !["apps/web/src/lib/schema", "@/lib/schema"].includes(
                helper.moduleId,
              )
            ) {
              return;
            }
            const options = local(context, node.arguments.at(0));
            if (!Array.isArray(options?.properties)) {
              return;
            }
            const entry = options.properties.findLast(
              (property: unknown) =>
                isAstNode(property) &&
                property.type === "Property" &&
                (property.computed !== true || isStringLiteral(property.key)) &&
                getPropertyName(property.key) === "onSubmit",
            );
            if (!isAstNode(entry)) {
              return;
            }
            const handler = local(context, entry.value);
            if (
              handler &&
              detachedMutation(context, handler) &&
              [node.callee, entry, handler].some(touched)
            ) {
              context.report({ node, messageId: "detached" });
            }
          },
          JSXElement(node) {
            const opening = node.openingElement;
            if (!isAstNode(opening) || !isForm(context, opening.name)) {
              return;
            }
            const fields = everyNode(node.children).filter(
              (field) =>
                field.type === "JSXOpeningElement" &&
                CONTROLS.has(jsxName(field.name) ?? "") &&
                prop(field, "onChange") !== null,
            );
            if (!fields.length) {
              return;
            }
            for (const name of SUBMIT) {
              const submit = local(context, prop(opening, name));
              if (!submit) {
                continue;
              }
              const handlers = [{ handler: submit, controls: fields }];
              const body = everyNode(submit.body);
              for (const call of body) {
                if (
                  call.type !== "CallExpression" ||
                  !isIdentifierReference(call.callee)
                ) {
                  continue;
                }
                const fn = local(context, call.callee);
                if (!fn || !isAstNode(fn.body)) {
                  continue;
                }
                // A single-flight wrapper keeps its own pending state for
                // the duration of a helper returned from its callback.
                let controls = fields;
                for (const wrapper of body) {
                  if (
                    wrapper.type !== "CallExpression" ||
                    !isAstNode(wrapper.callee) ||
                    memberPropertyName(wrapper.callee) !== "run" ||
                    !Array.isArray(wrapper.arguments)
                  ) {
                    continue;
                  }
                  const callback = unwrapExpression(wrapper.arguments.at(0));
                  const result = unwrapExpression(callback?.body);
                  if (
                    result === call ||
                    (result?.type === "AwaitExpression" &&
                      result.argument === call)
                  ) {
                    controls = editableFields(context, fields, {
                      receiver: wrapper.callee.object,
                    });
                  }
                }
                handlers.push({ handler: fn, controls });
              }
              for (const { handler, controls } of handlers) {
                if (controls.length === 0) {
                  continue;
                }
                const reset = resetsAfterWrite(context, handler, controls);
                if (!reset) {
                  continue;
                }
                if ([opening, ...fields, handler, reset].some(touched)) {
                  context.report({ node: opening, messageId: "stale" });
                }
                return;
              }
            }
          },
        };
      },
    },
  },
});
