# Stella API

The Stella backend API, served by its own HTTP core on `Bun.serve`
(`src/http/`).

## Getting Started

### Install dependencies

```bash
bun install
```

### Run the development server

```bash
bun --filter @stll/api dev
```

The API serves on [http://localhost:3001](http://localhost:3001) by default.

Run `bun run check:registrations` from the repository root after adding an API route or error type to report missing registrations together.

## Inspect ahead-of-time compilation

The [release image](Dockerfile) compiles the API and collaboration service separately.
From the repository root, inspect each entry point with the pinned Bun version.

```bash
bun check --aot --explain ./apps/api/src/server.ts
bun check --aot --explain ./apps/collab/src/index.ts
```

For a shared library, start with the service that imports it. Use
`--explain=json` to trace a ranked warning from `file` and `line` to its
`uses` in the service. Check `withOtherCauses` before changing a dependency.
A standalone consumer can omit the code that triggers the warning.

Compare the same entry point before and after the change. The
[Bun report](https://bun.com/docs/compiler/explain) counts static operations.
Measure runtime effects separately on representative inputs. To reproduce
release-only behavior, keep the Dockerfile's defines, assets and worker settings
and add `--explain` to the corresponding build command.
