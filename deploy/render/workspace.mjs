import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import Busboy from "busboy";
import yauzl from "yauzl";

const ROOT = path.join(tmpdir(), "rea-workspaces");
const TTL = 2 * 60 * 60 * 1000;
const MAX_UPLOAD = 100 * 1024 * 1024;
const MAX_EXPANDED = 250 * 1024 * 1024;
const MAX_FILES = 10000;

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}
function safeName(value) {
  return path.basename(String(value || "artifact.bin")).replace(/^\.+/, "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "artifact.bin";
}
async function bodyJson(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 16384) throw new Error("Request body too large."); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function newWorkspace(name) {
  await mkdir(ROOT, { recursive: true });
  const now = Date.now();
  for (const item of await readdir(ROOT)) {
    const full = path.join(ROOT, item);
    try { if (now - (await stat(full)).mtimeMs > TTL) await rm(full, { recursive: true, force: true }); } catch {}
  }
  const id = randomUUID(), directory = path.join(ROOT, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return { id, directory, name: safeName(name) };
}
function openZip(file) {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: true }, (e, z) => e ? reject(e) : resolve(z)));
}
async function extractZip(file, destination) {
  const zip = await openZip(file), root = path.resolve(destination) + path.sep;
  let count = 0, bytes = 0;
  return new Promise((resolve, reject) => {
    let done = false;
    const fail = error => { if (done) return; done = true; zip.close(); reject(error); };
    zip.on("error", fail);
    zip.on("entry", async entry => {
      try {
        const raw = entry.fileName;
        if (!raw || raw.includes("\\") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\0")) throw new Error("Unsafe archive path.");
        const parts = raw.split("/").filter(Boolean);
        if (parts.some(p => p === "." || p === "..")) throw new Error("Archive path traversal refused.");
        const target = path.resolve(destination, ...parts);
        if (!target.startsWith(root) && target !== path.resolve(destination)) throw new Error("Archive path escapes workspace.");
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff, kind = mode & 0o170000, dir = raw.endsWith("/");
        if (kind === 0o120000 || (kind && kind !== 0o100000 && kind !== 0o040000)) throw new Error("Links and special archive entries are not accepted.");
        if (dir) { await mkdir(target, { recursive: true }); zip.readEntry(); return; }
        count++; bytes += entry.uncompressedSize || 0;
        if (count > MAX_FILES || bytes > MAX_EXPANDED) throw new Error("Archive exceeds extraction limits.");
        if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > 200) throw new Error("Archive compression ratio too high.");
        if (entry.uncompressedSize > 0 && entry.compressedSize === 0) throw new Error("Invalid archive entry.");
        await mkdir(path.dirname(target), { recursive: true });
        const stream = await new Promise((resolveStream, rejectStream) => zip.openReadStream(entry, (e, s) => e ? rejectStream(e) : resolveStream(s)));
        await pipeline(stream, createWriteStream(target, { flags: "wx", mode: 0o600 }));
        zip.readEntry();
      } catch (error) { fail(error); }
    });
    zip.on("end", () => { if (!done) { done = true; resolve({ files: count, bytes }); } });
    zip.readEntry();
  });
}
async function inventory(root, originalName) {
  const files = [];
  async function walk(dir, depth = 0) {
    if (depth > 12 || files.length >= MAX_FILES) return;
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) await walk(full, depth + 1);
      else if (item.isFile()) files.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
  await walk(root);
  const manifest = files.some(x => /(^|\/)AndroidManifest\.xml$/i.test(x));
  const apk = /\.apk$/i.test(originalName) || manifest;
  const pe = /\.(exe|dll)$/i.test(originalName);
  const sources = files.filter(x => /\.(js|mjs|cjs|ts|tsx|jsx|py|java|kt|go|rs|c|cc|cpp|h|hpp|cs|swift|php|rb)$/i.test(x)).length;
  return { kind: apk ? "android-apk" : pe ? "windows-pe-candidate" : sources ? "source-project" : "binary-or-archive", fileCount: files.length, sourceCount: sources, hasAndroidManifest: manifest, sampleFiles: files.slice(0, 30) };
}
async function finish(ws, originalName, source, extraction) {
  const classification = await inventory(ws.directory, originalName);
  const ext = path.extname(originalName).toLowerCase();
  const projectPath = source === "github" || (source === "upload" && ext === ".zip") ? path.join(ws.directory, "project") : null;
  const artifactPath = source === "upload" && [".apk", ".aab", ".exe", ".dll", ".bin", ".elf", ".so", ".dylib"].includes(ext) ? path.join(ws.directory, originalName) : null;
  const absolutePath = projectPath || artifactPath || ws.directory;
  const result = { id: ws.id, name: ws.name, source, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + TTL).toISOString(), workspacePath: ws.directory, absolutePath, projectPath, artifactPath, originalName, extraction, classification };
  await writeFile(path.join(ws.directory, ".rea-workspace.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
  return result;
}
async function downloadGitHubArchive(response, destination) {
  if (!response.ok || !response.body) throw new Error("GitHub archive download failed: HTTP " + response.status);
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_UPLOAD) throw new Error("GitHub archive exceeds 100 MB.");
  let bytes = 0;
  const source = Readable.fromWeb(response.body);
  source.on("data", chunk => { bytes += chunk.length; if (bytes > MAX_UPLOAD) source.destroy(new Error("GitHub archive exceeds 100 MB.")); });
  await pipeline(source, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
}
async function importGitHub(req) {
  const body = await bodyJson(req);
  const owner = String(body.owner || "").trim(), repo = String(body.repo || "").trim(), ref = String(body.ref || "main").trim();
  if (!/^[\w.-]{1,100}$/.test(owner) || !/^[\w.-]{1,100}$/.test(repo) || !/^[\w./-]{1,200}$/.test(ref) || ref.includes("..")) throw new Error("Invalid GitHub owner, repository or ref.");
  const ws = await newWorkspace(owner + "-" + repo), archive = path.join(ws.directory, ".github.zip");
  try {
    const headers = { accept: "application/vnd.github+json", "user-agent": "REA-Workspace-Portal" };
    if (body.githubToken) headers.authorization = "Bearer " + String(body.githubToken);
    const response = await fetch("https://api.github.com/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/zipball/" + encodeURIComponent(ref), { headers, redirect: "follow", signal: AbortSignal.timeout(60000) });
    await downloadGitHubArchive(response, archive);
    const extraction = await extractZip(archive, path.join(ws.directory, "project"));
    await rm(archive, { force: true });
    return await finish(ws, repo + ".zip", "github", extraction);
  } catch (error) { await rm(ws.directory, { recursive: true, force: true }); throw error; }
}
async function upload(req) {
  const ws = await newWorkspace("uploaded-project"), tmp = path.join(ws.directory, ".incoming");
  let name = "upload.bin", seen = false, fileWrite = Promise.resolve();
  try {
    await new Promise((resolve, reject) => {
      const parser = Busboy({ headers: req.headers, limits: { files: 1, fileSize: MAX_UPLOAD } });
      parser.on("file", (_field, stream, info) => {
        if (seen) { stream.resume(); return; }
        seen = true; name = safeName(info.filename);
        stream.on("limit", () => reject(new Error("Upload exceeds 100 MB.")));
        fileWrite = pipeline(stream, createWriteStream(tmp, { flags: "wx", mode: 0o600 }));
      });
      parser.on("error", reject); parser.on("close", resolve); req.pipe(parser);
    });
    await fileWrite;
    if (!seen || !existsSync(tmp)) throw new Error("Select one file.");
    const ext = path.extname(name).toLowerCase(); let extraction = null;
    if ([".zip", ".apk", ".aab"].includes(ext)) {
      if (ext !== ".zip") { await rename(tmp, path.join(ws.directory, name)); extraction = await extractZip(path.join(ws.directory, name), path.join(ws.directory, "extracted")); }
      else { extraction = await extractZip(tmp, path.join(ws.directory, "project")); await rm(tmp, { force: true }); }
    } else await rename(tmp, path.join(ws.directory, name));
    return await finish(ws, name, "upload", extraction);
  } catch (error) { await rm(ws.directory, { recursive: true, force: true }); throw error; }
}
export async function handleWorkspaceRequest(req, res, pathname, expectedToken) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "api" || parts[1] !== expectedToken) return false;
  try {
    if (req.method === "GET" && parts[2] === "health") {
      json(res, 200, { status: "ready", maxUploadBytes: MAX_UPLOAD, maxExpandedBytes: MAX_EXPANDED, ttlMs: TTL });
    } else if (req.method === "POST" && parts[2] === "github") {
      json(res, 201, await importGitHub(req));
    } else if (req.method === "POST" && parts[2] === "upload") {
      json(res, 201, await upload(req));
    } else json(res, 404, { error: "Not found." });
  } catch (error) { json(res, 400, { error: error.message || "Workspace request failed." }); }
  return true;
}
