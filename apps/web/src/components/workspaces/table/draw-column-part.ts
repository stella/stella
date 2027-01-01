import type { ReactNode } from "react";

/**
 * What a column draws in its header or in a cell.
 *
 * Calls the column's function. `flexRender` mounts it as a component, and
 * columns are built anew with new data, so each drawing would be another
 * component: everything in it starts over, and an open menu closes. The
 * function therefore calls no hooks; what needs them is a component inside it.
 */
export const drawColumnPart = <Context>(
  part: string | ((context: Context) => ReactNode) | undefined,
  context: Context,
): ReactNode => (typeof part === "function" ? part(context) : part);
