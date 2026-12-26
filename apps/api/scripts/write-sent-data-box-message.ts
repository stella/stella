import { panic } from "better-result";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { requireLocalDevOpen } from "@/api/runtime-mode";
import { zfoFile } from "@/api/tests/fixtures/zfo";

// Writes a synthetic data-box message that a law firm sent to a court, for a
// journey that files it. Every name, box ID and number is invented.
//
// Usage: bun scripts/write-sent-data-box-message.ts
//   <output.zfo> <sender box> <recipient box> <subject>
requireLocalDevOpen("Writing a data box message");

await runScriptWithErrorOutput(async () => {
  const [output, senderBoxId, recipientBoxId, annotation] =
    process.argv.slice(2);
  if (!output || !senderBoxId || !recipientBoxId || !annotation) {
    panic("Name the output file, both boxes and the subject");
  }
  await Bun.write(
    output,
    await zfoFile({
      annotation,
      files: [
        {
          name: "podani.txt",
          mimeType: "text/plain",
          content: new TextEncoder().encode("Synthetic submission."),
        },
      ],
      recipientBoxId,
      recipientName: "Okresní soud v Testově",
      senderBoxId,
      senderName: "Advokátní kancelář Příklad",
      toHands: "",
    }),
  );
});
