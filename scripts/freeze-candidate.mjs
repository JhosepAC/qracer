import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { RULES_VERSION } from "../packages/game-core/src/driving.ts";
import { GENERATOR_VERSION } from "../packages/game-core/src/traffic.ts";
import { SESSION_VERSION } from "../packages/session-core/src/wire.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("branch", "--show-current") !== "main" || git("status", "--porcelain"))
  throw Error("Freeze requires a clean main checkout, including untracked files");
const root = resolve("apps/web/dist");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const files = [];
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isSymbolicLink()) throw Error("Candidate cannot contain symbolic links");
    if (entry.isDirectory()) await collect(path);
    else {
      const bytes = await readFile(path);
      files.push({
        path: relative(root, path).split(sep).join("/"),
        bytes: bytes.length,
        sha256: hash(bytes),
      });
    }
  }
}
await collect(root);
for (const required of [
  "play/index.html",
  "controller/index.html",
  "decoder-worker.js",
  "sw.js",
  "_headers",
  ".vite/manifest.json",
])
  if (!files.some((file) => file.path === required))
    throw Error(`Missing candidate resource: ${required}`);
const database = await readFile("apps/web/src/storage/database.ts", "utf8");
const schema = await readFile("apps/web/src/storage/model.ts", "utf8");
const dbVersion = Number(database.match(/export const DB_VERSION = (\d+)/)?.[1]);
const schemaVersion = Number(schema.match(/interface SaveData\s*\{\s*schemaVersion: (\d+)/)?.[1]);
if (!Number.isSafeInteger(dbVersion) || !Number.isSafeInteger(schemaVersion))
  throw Error("Storage contract must be reviewed before freezing");
const archive = resolve("artifacts/qracer-local-0.1.0.tar.gz");
for (const file of files) {
  if (file.path.startsWith(".vite/") || file.path === "bundle-report.json") continue;
  const packed = execFileSync("tar", ["-xOf", archive, `./web/${file.path}`], {
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (hash(packed) !== file.sha256) throw Error(`Stale package resource: ${file.path}`);
}
const packedRelay = execFileSync("tar", ["-xOf", archive, "./server.mjs"], {
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
});
if (hash(packedRelay) !== hash(await readFile("apps/relay-local/dist/server.mjs")))
  throw Error("Stale relay package");
const manifest = {
  candidate: "0.1.0-rc.1",
  status: "pending acceptance; not a production release",
  source: {
    commit: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    branch: "main",
    dirty: false,
  },
  contracts: {
    applicationProtocol: PROTOCOL_VERSION,
    sessionProtocol: SESSION_VERSION,
    rules: RULES_VERSION,
    generator: GENERATOR_VERSION,
    database: dbVersion,
    saveSchema: schemaVersion,
  },
  files: files.sort((a, b) => a.path.localeCompare(b.path)),
  localArchive: {
    path: "qracer-local-0.1.0.tar.gz",
    sha256: hash(await readFile(archive)),
  },
  createdAt: new Date().toISOString(),
};
await mkdir("artifacts/candidate", { recursive: true });
const candidate = resolve("artifacts/candidate/0.1.0-rc.1");
await mkdir(candidate);
const frozenArchive = resolve(candidate, manifest.localArchive.path);
await copyFile(archive, frozenArchive, constants.COPYFILE_EXCL);
if (hash(await readFile(frozenArchive)) !== manifest.localArchive.sha256)
  throw Error("Archive changed while freezing candidate");
await writeFile(resolve(candidate, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
  flag: "wx",
});
console.log(
  JSON.stringify({
    candidate: manifest.candidate,
    source: manifest.source,
    contracts: manifest.contracts,
    files: files.length,
    archiveSha256: manifest.localArchive.sha256,
  }),
);
