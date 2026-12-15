import { createCsrfMiddleware, createStart } from "@tanstack/react-start";

import { SSR_ERROR_ADAPTERS } from "@/ssr-error-serialization";

// Start checks server functions against cross-site requests by itself only
// while an app has no start instance, so this one carries the check.
const csrfMiddleware = createCsrfMiddleware({
  filter: ({ handlerType }) => handlerType === "serverFn",
});

export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware],
  serializationAdapters: [...SSR_ERROR_ADAPTERS],
}));
