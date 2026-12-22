import type { Block, HeadingLevel } from "@stll/legal-ast/document-ast";

import {
  DEFAULT_MAX_BLOCKS_PER_SHARD,
  DEFAULT_MAX_BYTES_PER_SHARD,
  type IngestedLibrarySection,
} from "./ingest-docx";
import { claimSectionSlug } from "./section-slug";
import { nothingStated } from "./section-statements";

export type ShardOptions = {
  maxBlocksPerShard?: number;
  maxBytesPerShard?: number;
};

export type BookHeading = { title: string; level: HeadingLevel };

type ChapterOptions<Item> = {
  items: readonly Item[];
  fallbackTitle: string;
  blockOf: (item: Item) => Block;
  headingOf: (item: Item, index: number) => BookHeading | undefined;
  prepareShard?: (
    items: readonly Item[],
  ) => Pick<IngestedLibrarySection, "pageProvenance">;
};

// A publisher's outline can start on a paragraph, and a visible heading
// can be absent from that outline. Keep section boundaries separate from
// rendering and split only between blocks, preserving the original anchors.
export const createBookSections = (
  slugFallback: string,
  {
    maxBlocksPerShard = DEFAULT_MAX_BLOCKS_PER_SHARD,
    maxBytesPerShard = DEFAULT_MAX_BYTES_PER_SHARD,
  }: ShardOptions,
) => {
  const sections: IngestedLibrarySection[] = [];
  let blockCount = 0;
  const nextBlockId = () => {
    blockCount += 1;
    return `b-${String(blockCount)}`;
  };
  const nextSuffix = new Map<string, number>();
  const appendChapter = <Item>({
    items,
    fallbackTitle,
    blockOf,
    headingOf,
    prepareShard,
  }: ChapterOptions<Item>) => {
    let currentTitle = fallbackTitle;
    let part = 1;
    let level: HeadingLevel = 1;
    let start = 0;
    let blocks: Block[] = [];
    let bytes = 0;
    const flush = () => {
      if (!blocks.length) {
        return;
      }
      const title = (
        part === 1 ? currentTitle : `${currentTitle} (${part})`
      ).slice(0, 512);
      const slug = claimSectionSlug(nextSuffix, {
        title,
        fallback: slugFallback,
        maxLength: 120,
      });
      // Resolve local note links only after shard boundaries are known, before
      // projecting plaintext from the finalized blocks.
      const metadata = prepareShard?.(
        items.slice(start, start + blocks.length),
      );
      sections.push({
        sectionIndex: sections.length,
        slug,
        title,
        headingLevel: level,
        parentSectionIndex: null,
        blocks,
        notes: [],
        stated: nothingStated(),
        ...metadata,
        plainText: blocks.map((block) => block.plainText).join("\n\n"),
      });
      start += blocks.length;
      blocks = [];
      bytes = 0;
    };
    for (const [index, item] of items.entries()) {
      const block = blockOf(item);
      const heading = headingOf(item, index);
      const size = Buffer.byteLength(block.plainText, "utf-8");
      if (heading) {
        flush();
        currentTitle = heading.title;
        level = heading.level;
        part = 1;
      } else if (
        blocks.length > 0 &&
        (blocks.length >= maxBlocksPerShard || bytes + size > maxBytesPerShard)
      ) {
        flush();
        part += 1;
      }
      blocks.push(block);
      bytes += size;
    }
    flush();
  };
  return { sections, appendChapter, nextBlockId };
};
