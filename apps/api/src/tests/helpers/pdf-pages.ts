import { openDarklineDocument } from "@/api/lib/files/darkline-document";

export async function inspectPdfPages(bytes: Uint8Array | ArrayBuffer) {
  const document = (await openDarklineDocument(new Uint8Array(bytes))).unwrap();
  try {
    return Array.from({ length: document.pageCount }, (_, index) => {
      const { pointWidth: width, pointHeight: height } = document
        .pageSize(index)
        .unwrap();
      return {
        width,
        height,
        text: document.text(index).unwrap(),
        lines: document.lines(index).unwrap(),
      };
    });
  } finally {
    document.close();
  }
}
