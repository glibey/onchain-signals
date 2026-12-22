// Builds what is published to npm: the MCP bridge as one file without dependencies, in dist-npm/.
// With ordinary dependencies the package weighs 138 MB installed, and the first `npx` takes about as long as
// Claude Code waits for a server to start (30 s).
//
//   npm run build:npm     build only
//   npm run release       check, build and publish
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Open-source licenses ask to keep their text with the code, so the ones of all bundled packages ship next to it. */
function licenses(bundled) {
  const packages = new Set(bundled.map((file) => file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean));
  const entries = [...packages].sort().map((dir) => {
    const { name, version, license } = json(join(root, dir, "package.json"));
    const texts = readdirSync(join(root, dir)).filter((f) => /^(licen[cs]e|notice)/i.test(f)).map((f) => readFileSync(join(root, dir, f), "utf8").trim());
    return [`${name} ${version} (${license})`, ...texts].join("\n\n");
  });
  return `dist/mcp.js includes code of these packages.\n\n${entries.join(`\n\n${"-".repeat(80)}\n\n`)}\n`;
}

/** Writes the package into `out` (created if missing, not cleaned). */
export async function buildPackage(out) {
  mkdirSync(join(out, "dist"), { recursive: true });
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: ["src/mcp.ts"],
    outfile: join(out, "dist/mcp.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    // Some bundled packages are CommonJS and load Node's own modules with require().
    banner: { js: `import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);` },
    metafile: true,
    logLevel: "warning",
  });
  const [{ inputs }] = Object.values(metafile.outputs);
  writeFileSync(join(out, "THIRD-PARTY-LICENSES.txt"), licenses(Object.keys(inputs)));

  // The same package.json, without what only the server and development need. The server needs a newer Node than this.
  const { scripts, dependencies, devDependencies, ...pkg } = json(join(root, "package.json"));
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ ...pkg, engines: { node: ">=20.12" } }, null, 2)}\n`);
  for (const file of ["README.md", "CHANGELOG.md", "LICENSE"]) copyFileSync(join(root, file), join(out, file));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = join(root, "dist-npm");
  rmSync(out, { recursive: true, force: true });
  await buildPackage(out);
  console.log(`Built ${out}`);
}
