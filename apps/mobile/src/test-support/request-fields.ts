import type { ServerRequestFields } from "@/connection/server-request-fields";

/** A server that names no request fields, as one older than the list. */
export const NO_ANNOUNCED_FIELDS: ServerRequestFields = {
  read: async () => await Promise.resolve(),
  takes: () => false,
  lacks: () => true,
};

/** A server that takes every field the app may send. */
export const ALL_ANNOUNCED_FIELDS: ServerRequestFields = {
  read: async () => await Promise.resolve(),
  takes: () => true,
  lacks: () => false,
};
