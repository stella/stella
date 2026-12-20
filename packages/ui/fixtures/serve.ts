import path from "node:path";
import tailwindcss from "@tailwindcss/postcss";
import postcss from "postcss";

const styles = postcss([tailwindcss()]);
const fixtures = new Bun.Glob("src/**/*.fixture.html");
const { outputs } = await Bun.build({
  entrypoints: Array.from(fixtures.scanSync(".")),
  root: ".",
  target: "browser",
  splitting: true,
  plugins: [
    {
      name: "fixture-styles",
      setup(build) {
        build.onLoad({ filter: /\.fixture\.css$/u }, async ({ path: file }) => {
          const { css } = await styles.process(await Bun.file(file).text(), {
            from: file,
          });
          return { contents: css, loader: "css" };
        });
      },
    },
  ],
});

Bun.serve({
  hostname: "127.0.0.1",
  port: 4174,
  routes: Object.fromEntries(
    outputs.map((file) => [
      path.posix.join("/", file.path),
      // Browser module scripts require a JavaScript MIME type. Bun.file
      // infers it from the output extension without opening a file.
      new Response(file, {
        headers: { "Content-Type": Bun.file(file.path).type },
      }),
    ]),
  ),
  fetch: () => new Response("Not found", { status: 404 }),
});
