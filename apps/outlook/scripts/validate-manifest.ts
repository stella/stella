import { panic } from "better-result";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { validateXML } from "xmllint-wasm";

const APP_ROOT = path.resolve(import.meta.dirname, "..");
const SCHEMA_DIR = path.resolve(APP_ROOT, "schemas");
const ROOT_SCHEMA = "OfficeAppManifestV1_1.xsd";

export class ManifestValidationError extends Error {
  override readonly name = "ManifestValidationError";
  readonly manifestPath: string;
  readonly details: string;

  constructor(manifestPath: string, details: string) {
    super(`Manifest ${manifestPath} failed XSD validation:\n${details}`);
    this.manifestPath = manifestPath;
    this.details = details;
  }
}

const readSchemas = async () => {
  if (!existsSync(path.resolve(SCHEMA_DIR, ROOT_SCHEMA))) {
    panic(
      `Missing vendored manifest schema ${ROOT_SCHEMA} in ${SCHEMA_DIR}. ` +
        `The XSD set in apps/outlook/schemas/ is required for offline validation.`,
    );
  }
  const names = readdirSync(SCHEMA_DIR).filter((name) => name.endsWith(".xsd"));
  return await Promise.all(
    names.map(async (fileName) => ({
      fileName,
      contents: await Bun.file(path.resolve(SCHEMA_DIR, fileName)).text(),
    })),
  );
};

export const validateManifestFile = async (manifest: string): Promise<void> => {
  const manifestPath = path.resolve(manifest);
  if (!existsSync(manifestPath)) {
    panic(`Manifest not found: ${manifestPath}`);
  }

  const schemas = await readSchemas();
  const result = await validateXML({
    xml: {
      fileName: "manifest.xml",
      contents: await Bun.file(manifestPath).text(),
    },
    schema: schemas.filter(({ fileName }) => fileName === ROOT_SCHEMA),
    // The root schema imports its siblings by file name; the validator has no
    // filesystem or network, so every sibling is handed to it.
    preload: schemas.filter(({ fileName }) => fileName !== ROOT_SCHEMA),
  });
  if (!result.valid) {
    throw new ManifestValidationError(manifestPath, result.rawOutput);
  }
};

if (import.meta.main) {
  const target = process.argv[2];
  if (!target) {
    panic("Usage: bun scripts/validate-manifest.ts <manifest.xml>");
  }
  try {
    await validateManifestFile(target);
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
  process.stdout.write(
    `OK: ${path.resolve(target)} is a valid Outlook add-in manifest\n`,
  );
}
