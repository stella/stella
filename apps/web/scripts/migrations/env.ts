import { MigrationError } from "./queue";

export const gatewaySettings = () => {
  const code = process.env["STELLA_MIGRATION_CODE"];
  const origin = process.env["STELLA_MIGRATION_ORIGIN"];
  const port = Number(process.env["STELLA_MIGRATION_PORT"] ?? "8817");
  if (
    !code ||
    !/^[a-zA-Z0-9_-]{43,128}$/u.test(code) ||
    code === process.env["STELLA_API_KEY"]
  ) {
    throw new MigrationError({
      message: "Configure an independent, random migration access code.",
    });
  }
  if (
    !origin ||
    new URL(origin).origin !== origin ||
    new URL(origin).protocol !== "https:" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new MigrationError({
      message: "Configure the exact HTTPS web origin and a valid worker port.",
    });
  }
  return { code, origin, port };
};
