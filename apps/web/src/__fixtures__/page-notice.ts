/** The layout reservation is inert. Wait for the announced row, then for
 * the requested wording, which can depend on a later membership read. */
export const findPageNotice = async (
  scope: { findByRole: (role: "alert") => Promise<HTMLElement> },
  message: string,
) => {
  const { within } = await import("@testing-library/react");
  const row = await scope.findByRole("alert");
  await within(row).findByText(message);
  return row;
};
