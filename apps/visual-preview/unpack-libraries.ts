import { brotliDecompressSync } from "node:zlib";

await Bun.write(
  "/al2023.tar",
  brotliDecompressSync(await Bun.file("/chromium/al2023.tar.br").bytes()),
);
