import { DOCUMENT_VERSION_UPLOAD_TRANSPORT } from "./generated/document-version-upload-transport.js";
import { SELLER_LOGO_CAPABILITIES } from "./set-seller-logo.js";

type HandwrittenCliTransport =
  "local" | "oauth" | "mcp-capabilities" | "mcp-presigned-upload";

type HandwrittenCliCommandSpec = {
  readonly transport: HandwrittenCliTransport;
  /** Capability IDs invoked directly by this command (verified against the live catalog). */
  readonly capabilities: readonly string[];
};

/**
 * Exhaustive manifest of non-generated top-level routes mounted in
 * `buildRootRoute`. Adding a handwritten command without declaring its
 * transport and capability dependencies here fails `build-cli-tree.test.ts`.
 */
export const HANDWRITTEN_CLI_COMMANDS: Readonly<
  Record<string, HandwrittenCliCommandSpec>
> = {
  auth: {
    transport: "oauth",
    capabilities: [],
  },
  batch: {
    transport: "mcp-capabilities",
    capabilities: [],
  },
  compatibility: {
    transport: "local",
    capabilities: [],
  },
  doctor: {
    transport: "local",
    capabilities: [],
  },
  reference: {
    transport: "mcp-capabilities",
    capabilities: [],
  },
  "seller-profile": {
    transport: "mcp-presigned-upload",
    capabilities: [
      SELLER_LOGO_CAPABILITIES.reserve,
      SELLER_LOGO_CAPABILITIES.store,
    ],
  },
  tools: {
    transport: "local",
    capabilities: [],
  },
  update: {
    transport: "local",
    capabilities: [],
  },
  upload: {
    transport: "mcp-presigned-upload",
    capabilities: [
      "properties.list",
      DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.reserve,
      DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.finalize,
      DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.abort,
    ],
  },
};
