// Testing Library waits awaited inside a React `act()` scope.
//
// A wait clears `IS_REACT_ACT_ENVIRONMENT` while it polls, but an enclosing
// `act()` still holds React's act queue, so React logs "The current testing
// environment is not configured to support act(...)" for every update the wait
// is waiting for. End the `act()` before the wait.
import { type CallExpression, walk } from "../packages/scripts/src/syntax-tree";
import { parseSyntax } from "./parse-memo";

const WAIT_NAME = /^(?:waitFor|waitForElementToBeRemoved|find(?:All)?By\w+)$/u;
const WAIT_TEXT = /\b(?:waitFor|find(?:All)?By)/u;
const ACT_TEXT = /\bact\b/u;

const calledName = ({ callee }: CallExpression): string | undefined => {
  if (callee.type === "Identifier") {
    return callee.name;
  }
  return callee.type === "MemberExpression" &&
    callee.property.type === "Identifier"
    ? callee.property.name
    : undefined;
};

export const countWaitsInsideAct = (content: string, file: string): number => {
  if (!ACT_TEXT.test(content) || !WAIT_TEXT.test(content)) {
    return 0;
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  let count = 0;
  walk(program, (node, ancestors) => {
    if (
      node.type === "CallExpression" &&
      WAIT_NAME.test(calledName(node) ?? "") &&
      ancestors.some(
        (ancestor) =>
          ancestor.type === "CallExpression" && calledName(ancestor) === "act",
      )
    ) {
      count += 1;
    }
  });
  return count;
};
