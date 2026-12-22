import { panic } from "better-result";
import { Asset } from "expo-asset";
import { File, FileMode } from "expo-file-system";

import engine from "@stll/pdf-engine/darkline.wasm";

import { encodeChunk } from "@/components/document-viewer/chunks";

// Metro gives native code the packaged asset. A release WKWebView cannot
// reliably fetch a file URL from its own local document origin.
export const readPdfEngine = async (offset: number, length: number) => {
  const asset = await Asset.fromModule(
    typeof engine === "object" ? engine.uri : engine,
  ).downloadAsync();
  const file = new File(asset.localUri ?? panic("Missing bundled PDF engine"));
  const handle = file.open(FileMode.ReadOnly);
  try {
    handle.offset = offset;
    const size = file.size;
    return {
      size,
      base64: encodeChunk(
        await handle.readBytes(Math.min(size - offset, length)),
      ),
    };
  } finally {
    handle.close();
  }
};
