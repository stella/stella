import { beforeAll, expect, test } from "bun:test";

import initReader, { PdfDocument } from "@stll/pdf-engine";
import init, { DocumentEditor, SignatureField } from "@stll/pdf-engine/content";
import editorPath from "@stll/pdf-engine/content.wasm" with { type: "file" };
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import { splitPng } from "@stll/pdf-engine/image-fixture";
import { rawBytesCarrySignature } from "@stll/pdf-engine/signatures";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  type ContentCommand,
  editContent,
  type EditReply,
  type Shape,
} from "./content-edit";

beforeAll(async () => {
  await initReader({
    module_or_path: await Bun.file(enginePath).arrayBuffer(),
  });
  await init({ module_or_path: await Bun.file(editorPath).arrayBuffer() });
});
const original = (rotation = 0) => {
  const pdf = new PdfFixture();
  for (const name of ["Exhibit A", "Exhibit B"]) {
    const page = pdf.addPage({ width: 200, height: 300 });
    page.setRotation(rotation);
    page.drawText(name, { x: 20, y: 250, size: 12 });
    page.drawText("Filed", { x: 20, y: 180, size: 12 });
  }
  return pdf.bytes();
};
const changed = (reply: EditReply) => {
  if (reply.type !== "changed") {
    throw new Error("Expected an edited PDF");
  }
  return reply;
};

test.each([0, 90, 180, 270])(
  "an edit at %i degrees replaces only the selected run on the displayed page and can be reopened",
  async (rotation) => {
    const bytes = original(rotation);
    const snapshot = bytes.slice();
    const request = { bytes, page: 2 };
    const inspected = await editContent({
      ...request,
      command: { type: "inspect" },
    });
    if (inspected.type !== "ready") {
      throw new Error("Expected preview");
    }
    const line = inspected.preview.lines.find(
      (item) => item.text === "Exhibit B",
    );
    if (!line) {
      throw new Error("Expected exhibit heading");
    }
    const bounds = line.bounds;
    expect(
      await editContent({
        ...request,
        command: {
          type: "read",
          angle: line.angle,
          bounds,
          expected: "Exhibit A",
        },
      }),
    ).toEqual({ type: "failed" });
    const read = await editContent({
      ...request,
      command: { type: "read", angle: line.angle, bounds, expected: line.text },
    });
    if (read.type !== "line") {
      throw new Error("Expected editable text");
    }
    expect(
      await rejectionOf(
        editContent({
          ...request,
          command: {
            type: "replace",
            bounds,
            original: read.run,
            style: read.run,
            text: "Approved for filing with the court today",
          },
        }),
      ),
    ).toBe("text_does_not_fit");
    const updated = changed(
      await editContent({
        ...request,
        command: {
          type: "replace",
          bounds,
          original: read.run,
          style: read.run,
          text: "Exhibit C",
        },
      }),
    );
    using reopened = new PdfDocument(updated.bytes);
    expect(reopened.pageCount).toBe(2);
    expect(reopened.text(0)).toContain("Exhibit A");
    expect(reopened.text(1)).toContain("Exhibit C");
    expect(reopened.text(1)).not.toContain("Exhibit B");
    expect(reopened.text(1)).toContain("Filed");
    expect(bytes).toEqual(snapshot);
  },
);

test("changing only formatting preserves the text and updates the saved font", async () => {
  const bytes = original();
  const source = await editContent({
    page: 1,
    bytes,
    command: { type: "inspect" },
  });
  if (source.type !== "ready") {
    throw new Error("Missing original preview");
  }
  const line = source.preview.lines.find((item) => item.text === "Filed");
  if (!line) {
    throw new Error("Missing line");
  }
  const bounds = line.bounds;
  const read = await editContent({
    page: 1,
    bytes,
    command: { type: "read", angle: line.angle, bounds, expected: line.text },
  });
  if (read.type !== "line") {
    throw new Error("Missing original font");
  }
  const edited = changed(
    await editContent({
      page: 1,
      bytes,
      command: {
        type: "replace",
        bounds,
        original: read.run,
        text: line.text,
        style: { size: 11, bold: true, italic: true },
      },
    }),
  );
  const updated = edited.preview.lines.find((item) => item.text === "Filed");
  if (!updated) {
    throw new Error("Missing styled line");
  }
  const result = await editContent({
    page: 1,
    bytes: edited.bytes,
    command: {
      type: "read",
      angle: updated.angle,
      bounds: updated.bounds,
      expected: line.text,
    },
  });
  expect(result).toMatchObject({
    type: "line",
    run: { text: "Filed", size: 11, bold: true, italic: true },
  });
});

test("styled Czech text survives reopening with embedded glyphs", async () => {
  const text = "Příloha č. 1";
  const revision = changed(
    await editContent({
      page: 1,
      bytes: original(),
      command: {
        type: "text",
        text,
        size: 12,
        bold: true,
        italic: true,
        bounds: [10, 150, 180, 185],
      },
    }),
  );
  using pdf = new PdfDocument(revision.bytes);
  expect(pdf.text(0)).toContain(text);
});

test("inserted text is searchable and subsequent markup survives a rewrite", async () => {
  const page = 1;
  let revision = changed(
    await editContent({
      page,
      bytes: original(),
      command: {
        type: "text",
        text: "Approved",
        size: 12,
        bold: true,
        italic: true,
        bounds: [10, 150, 180, 185],
      },
    }),
  );
  const shapes: Shape[] = ["line", "arrow", "ink", "rectangle", "ellipse"];
  for (const [index, kind] of shapes.entries()) {
    const top = 195 + index * 20;
    using before = new PdfDocument(revision.bytes);
    const previous = before.paint(0, 200, 300, true);
    const next = changed(
      await editContent({
        page,
        bytes: revision.bytes,
        command: { type: "shape", kind, points: [15, top, 120, top + 12] },
      }),
    );
    using pdf = new PdfDocument(next.bytes);
    expect(pdf.text(0)).toContain("Approved");
    expect(pdf.text(1)).not.toContain("Approved");
    const pixels = pdf.paint(0, 200, 300, true);
    const start = (top - 4) * 200 * 4;
    expect(pixels.subarray(0, start)).toEqual(previous.subarray(0, start));
    expect(pixels.subarray(start)).not.toEqual(previous.subarray(start));
    revision = next;
  }
});

test("an inserted PNG remains targetable after save, resize, move and replacement", async () => {
  const file = new File([splitPng(8, 4).slice()], "figure.png", {
    type: "image/png",
  });
  const inserted = changed(
    await editContent({
      bytes: original(),
      page: 1,
      command: {
        type: "image",
        file,
        id: "figure",
        bounds: [10, 140, 110, 190],
      },
    }),
  );
  const image = inserted.preview.images.at(0);
  if (!image) {
    throw new Error("Missing image");
  }
  expect(image.movable).toBe(true);
  const moved = changed(
    await editContent({
      bytes: inserted.bytes,
      page: 1,
      command: { type: "move", id: image.id, bounds: [20, 160, 140, 220] },
    }),
  );
  expect(moved.preview.images.at(0)?.bounds).toEqual([20, 160, 140, 220]);
  const replacement = new File([splitPng(1, 1).slice()], "red.png", {
    type: "image/png",
  });
  const replaced = changed(
    await editContent({
      bytes: moved.bytes,
      page: 1,
      command: { type: "replaceImage", id: image.id, file: replacement },
    }),
  );
  expect(replaced.preview.images).toHaveLength(1);
  const pixel = (bytes: Uint8Array) => {
    using doc = new PdfDocument(bytes);
    const offset = (185 * 200 + 95) * 4;
    return [...doc.paint(0, 200, 300, true).slice(offset, offset + 3)];
  };
  expect(pixel(moved.bytes)).toEqual([0, 0, 255]);
  expect(pixel(replaced.bytes)).toEqual([255, 0, 0]);
});

test("signature evidence requires a separate unsigned baseline before editing", async () => {
  using source = new DocumentEditor(original());
  using field = new SignatureField();
  field.stamp(
    source,
    0,
    [0, 0, 20, 20],
    [20, 20],
    [1, 0, 0, 1, 0, 0],
    new TextEncoder().encode("0 0 20 20 re f"),
  );
  const bytes = field.reserve(source, 2048, "D:20260101000000Z", "", "");
  const snapshot = bytes.slice();
  const command = {
    type: "shape",
    kind: "line",
    points: [0, 0, 50, 50],
  } as const satisfies ContentCommand;
  for (const input of [
    bytes,
    new Uint8Array([
      ...original(),
      ...new TextEncoder().encode("\n% /ByteRange"),
    ]),
  ]) {
    const request = { bytes: input, page: 2 };
    expect(
      await editContent({ ...request, command: { type: "inspect" } }),
    ).toEqual({ type: "signed" });
    expect(await editContent({ ...request, command })).toEqual({
      type: "blocked",
    });
    const copy = await editContent({
      ...request,
      command: { type: "unsignedCopy" },
    });
    if (copy.type !== "prepared") {
      throw new Error("Expected unsigned baseline");
    }
    expect(copy.preview.page).toBe(2);
    expect(copy.preview.lines.map((line) => line.text)).toContain("Exhibit B");
    expect(rawBytesCarrySignature(copy.bytes)).toBe(false);
    using unsigned = new PdfDocument(copy.bytes);
    using plain = new PdfDocument(original());
    expect(unsigned.paint(0, 200, 300, true)).toEqual(
      plain.paint(0, 200, 300, true),
    );
    const updated = changed(
      await editContent({ ...request, bytes: copy.bytes, command }),
    );
    expect(rawBytesCarrySignature(updated.bytes)).toBe(false);
    using reopened = new DocumentEditor(updated.bytes);
    expect(reopened.protected).toBe(false);
  }
  expect(bytes).toEqual(snapshot);
});

test("positioned pieces of one word edit together without joining columns or rows", async () => {
  const pdf = new PdfFixture();
  const page = pdf.addPage({ width: 300, height: 200 });
  page.operators(
    "BT /Courier 10 Tf 10 150 Td (Bui) Tj 18 0 Td (ld) Tj 12 0 Td (ing) Tj 100 0 Td (East) Tj ET",
  );
  page.drawText("Neighbor", { x: 10, y: 138, size: 10 });
  const request = { bytes: pdf.bytes(), page: 1 };
  const source = await editContent({
    ...request,
    command: { type: "inspect" },
  });
  if (source.type !== "ready") {
    throw new Error("Missing preview");
  }
  const line = source.preview.lines.at(0);
  if (!line) {
    throw new Error("Missing first line");
  }
  expect(line.text).toBe("Building");
  const read = await editContent({
    ...request,
    command: {
      type: "read",
      bounds: line.bounds,
      angle: line.angle,
      expected: line.text,
    },
  });
  if (read.type !== "line") {
    throw new Error("Missing positioned text");
  }
  const output = changed(
    await editContent({
      ...request,
      command: {
        type: "replace",
        bounds: line.bounds,
        original: read.run,
        style: read.run,
        text: "Office",
      },
    }),
  );
  using reopened = new PdfDocument(output.bytes);
  expect(reopened.text(0).trim().split(/\s+/u)).toEqual([
    "Office",
    "East",
    "Neighbor",
  ]);
});
