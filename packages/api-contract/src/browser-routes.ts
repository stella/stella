// The declaration generator hashes this module's runtime import graph.
// Keep route identities independent of validators and platform bindings.
export const liveBrowserRoutes = {
  readContact: { method: "GET", path: "/v1/contacts/:contactId" },
} as const;
