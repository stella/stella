/** A menu keeps arrows and Escape. Enter either picks a row or submits the field. */
export const isMenuNavigationKey = (
  key: string,
  enterOwner: "menu" | "field",
): boolean =>
  key === "Escape" ||
  key === "ArrowDown" ||
  key === "ArrowUp" ||
  (key === "Enter" && enterOwner === "menu");
