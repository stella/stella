import { Result } from "better-result";

import type {
  DroppedFileTree,
  DroppedFileTreeFile,
} from "@/hooks/external-file-drop.logic";
import { ClientOperationError } from "@/lib/errors/client";
import { validateUploadFileSize } from "@/lib/files/upload-file-validation";

const DIRECTORY_PATH_SEPARATOR = "\0";

type DirectoryUploadStep = {
  /** The folder's place in the plan; the reservation echoes it back. */
  key: string;
  name: string;
  parentKey: string | null;
};

type FileUploadPlacement = {
  file: File;
  parentKey: string | null;
};

export type DroppedFolderUploadPlan = {
  directories: DirectoryUploadStep[];
  files: FileUploadPlacement[];
};

/** Names a path within the plan. It holds a NUL, so it is never sent. */
const directoryPathKey = (pathSegments: readonly string[]): string =>
  pathSegments.join(DIRECTORY_PATH_SEPARATOR);

const assertValidPathSegment = (segment: string): void => {
  if (segment.length > 0) {
    return;
  }

  throw new ClientOperationError({
    action: "plan-dropped-folder-upload",
    message: "Dropped file tree contains an empty path segment",
  });
};

const assertValidFilePath = ({ pathSegments }: DroppedFileTreeFile): void => {
  if (pathSegments.length > 0) {
    return;
  }

  throw new ClientOperationError({
    action: "plan-dropped-folder-upload",
    message: "Dropped file tree contains a file without a path",
  });
};

const addDirectoryPath = (
  directoriesByPath: Map<string, DirectoryUploadStep>,
  pathSegments: readonly string[],
): DirectoryUploadStep | null => {
  let latest: DirectoryUploadStep | null = null;

  for (let depth = 1; depth <= pathSegments.length; depth += 1) {
    const prefix = pathSegments.slice(0, depth);
    const name = prefix.at(-1);
    if (name === undefined) {
      return latest;
    }
    assertValidPathSegment(name);

    const path = directoryPathKey(prefix);
    const existing = directoriesByPath.get(path);
    if (existing) {
      latest = existing;
      continue;
    }

    const directory: DirectoryUploadStep = {
      key: String(directoriesByPath.size),
      name,
      parentKey: latest?.key ?? null,
    };
    directoriesByPath.set(path, directory);
    latest = directory;
  }

  return latest;
};

export const buildDroppedFolderUploadPlan = (
  tree: DroppedFileTree,
): DroppedFolderUploadPlan => {
  const directoriesByPath = new Map<string, DirectoryUploadStep>();

  for (const directoryPath of tree.directoryPaths) {
    addDirectoryPath(directoriesByPath, directoryPath);
  }

  const files: FileUploadPlacement[] = [];
  for (const droppedFile of tree.files) {
    assertValidFilePath(droppedFile);
    const parentPath = droppedFile.pathSegments.slice(0, -1);
    const parent = addDirectoryPath(directoriesByPath, parentPath);
    files.push({
      file: droppedFile.file,
      parentKey: parent?.key ?? null,
    });
  }

  return {
    directories: [...directoriesByPath.values()],
    files,
  };
};

export type FolderReservableFile = {
  /** The file's index in the plan; the folder reservation echoes it back. */
  key: string;
  placement: FileUploadPlacement;
};

/**
 * The plan's files the folder reservation can accept. A file of a size the
 * API refuses is left out: it takes the single-file path, where that file
 * fails alone instead of the whole folder.
 */
export const folderReservableFiles = (
  plan: DroppedFolderUploadPlan,
): FolderReservableFile[] =>
  plan.files.flatMap((placement, index) =>
    Result.isOk(validateUploadFileSize(placement.file.size))
      ? [{ key: String(index), placement }]
      : [],
  );
