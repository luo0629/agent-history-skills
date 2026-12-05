import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const pkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, "package.json"), "utf8")
);

const outFile = path.join(
  rootDir,
  "skills",
  "agent-history",
  "scripts",
  "agent-history.mjs"
);

fs.mkdirSync(path.dirname(outFile), { recursive: true });

await build({
  entryPoints: [path.join(rootDir, "src", "cli.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  target: "node22.5",
  format: "esm",
  packages: "bundle",
  minifySyntax: true,
  minifyWhitespace: false,
  minifyIdentifiers: false,
  keepNames: true,
  define: {
    __SKILL_VERSION__: JSON.stringify(pkg.version)
  },
  external: ["node:*"],
  logLevel: "info"
});

try {
  fs.chmodSync(outFile, 0o755);
} catch {
  // Ignore chmod errors on Windows
}

const stat = fs.statSync(outFile);
const kb = (stat.size / 1024).toFixed(1);
console.log(`Built self-contained skill script: ${path.relative(rootDir, outFile)} (${kb} KB)`);
