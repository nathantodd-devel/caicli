import { build } from "esbuild";
import { gzipSync } from "node:zlib";

import pc from "picocolors";
import ts from "typescript";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";

await rm("build/", { recursive: true, force: true });
await mkdir("build/");

// The programs to build, each with its own esbuild call (and so its own metafile).
const programs = {
  // The `cai` command: the CLI and the full-screen TUI. The TUI is loaded with a dynamic
  // import() from cli.ts, so splitting puts it (and Ink/React) in its own chunk that plain
  // CLI commands like `cai search` never load.
  cli: {
    entrypoints: [{ in: "src/cli.ts", out: "cai" }],
    splitting: true,
  },
};

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

if (!process.argv.includes("--no-check")) {
  const configPath = ts.findConfigFile(
    "./",
    ts.sys.fileExists,
    "tsconfig.json",
  );

  if (!configPath) {
    throw new Error("Could not find tsconfig.json");
  }

  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);

  if (configFile.error) {
    throw new Error(
      ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"),
    );
  }

  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, "./");

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: {
      ...parsed.options,
      declaration: true,
      emitDeclarationOnly: true,
    },
  });

  const emitResult = program.emit();

  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .concat(emitResult.diagnostics);

  if (diagnostics.length > 0) {
    console.error(
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: process.cwd,
        getNewLine: () => "\n",
      }),
    );

    process.exit(1);
  }
}
if (!process.argv.includes("--no-build")) {
  const shared = {
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outdir: "build",
    sourcemap: true,
    packages: "external",
    banner: { js: "#!/usr/bin/env node" },
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: true,
    metafile: true,
  };

  // Each build call's esbuild metafile is kept as build/metafile.<variant>.json, loadable into
  // https://esbuild.github.io/analyze/.
  const writeMetafile = (variant, result) =>
    writeFile(
      `build/metafile.${variant}.json`,
      JSON.stringify(result.metafile, null, 2) + "\n",
    );

  const outputs = {};
  for (const [variant, program] of Object.entries(programs)) {
    const result = await build({
      ...shared,
      entryPoints: program.entrypoints,
      splitting: program.splitting ?? false,
    });
    await writeMetafile(variant, result);
    Object.assign(outputs, result.metafile.outputs);
  }
  // The entry point is run directly as the `cai` bin.
  await chmod("build/cai.js", 0o755);

  const maxFilenameLen = Math.max(
    ...Object.keys(outputs).map((filename) => filename.length),
  );

  for (const [filename, meta] of Object.entries(outputs)) {
    const gzipSize = gzipSync(await readFile(filename)).length;

    console.log(
      `${filename.padEnd(maxFilenameLen + 2)}` +
        `${pc.yellow(formatBytes(meta.bytes).padEnd(9))}` +
        ` ${pc.dim("│ gzip: ")}${pc.yellow(formatBytes(gzipSize))}`,
    );
  }
}
console.log("Build complete.");
