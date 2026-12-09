import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { handleWorkspaceRequest } from "./workspace.mjs";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 10000);
const MCP_PORT = Number(process.env.MCP_INTERNAL_PORT || 8765);
const GENERATED_SECRET = process.env.MCP_PATH_TOKEN || "";
const PATH_TOKEN = Buffer.from(GENERATED_SECRET, "base64").toString("base64url");
const REA_CLI = fileURLToPath(new URL("./node_modules/rea-agents/scripts/rea.mjs", import.meta.url));

if (Buffer.from(GENERATED_SECRET, "base64").length < 32 || !/^[A-Za-z0-9_-]{43}$/.test(PATH_TOKEN)) {
  throw new Error("MCP_PATH_TOKEN must be Render's generated base64 secret (at least 256 bits).");
}
if (!existsSync(REA_CLI)) {
  throw new Error(`REA CLI not found at ${REA_CLI}; check that rea-agents is installed as a production dependency.`);
}

const publicPath = `/mcp/${PATH_TOKEN}`;
let ready = false;
let stopping = false;
let rea;

function waitForPort(port, child, timeoutMs = 180_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        reject(new Error(`REA exited during startup (code ${child.exitCode}, signal ${child.signalCode}).`));
        return;
      }
      const socket = connect({ host: HOST, port });
      socket.setTimeout(700);
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      const retry = () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) {
          reject(new Error("Timed out waiting for the REA MCP listener."));
        } else {
          setTimeout(attempt, 400);
        }
      };
      socket.once("error", retry);
      socket.once("timeout", retry);
    };
    attempt();
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://gateway.invalid");

  if (req.method === "GET" && url.pathname === "/healthz") {
    const status = ready ? 200 : 503;
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(ready ? "ok" : "starting");
    return;
  }

  if (url.pathname === `/portal/${PATH_TOKEN}` && req.method === "GET") {
    const page = await readFile(new URL("./portal.html", import.meta.url));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
    res.end(page);
    return;
  }
  if (url.pathname.startsWith(`/api/${PATH_TOKEN}/`)) {
    await handleWorkspaceRequest(req, res, url.pathname, PATH_TOKEN);
    return;
  }

  if (url.pathname !== publicPath) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("not found");
    return;
  }

  if (!ready) {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8", "retry-after": "5", "cache-control": "no-store" });
    res.end("REA MCP is starting");
    return;
  }

  const headers = { ...req.headers, host: `${HOST}:${MCP_PORT}` };
  delete headers.origin;
  delete headers.authorization;
  delete headers["x-forwarded-host"];
  delete headers["x-forwarded-proto"];

  const upstream = httpRequest({
    host: HOST,
    port: MCP_PORT,
    method: req.method,
    path: `/mcp${url.search}`,
    headers,
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });

  upstream.on("error", (error) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end("REA MCP upstream unavailable");
    console.error("MCP proxy error:", error.message);
  });

  req.on("aborted", () => upstream.destroy());
  res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
  req.pipe(upstream);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`REA MCP gateway bound to 0.0.0.0:${PORT}; starting installed REA CLI.`);
  startRea();
});

function startRea() {
  console.log(`Starting installed REA CLI with Node ${process.version} on 127.0.0.1:${MCP_PORT}.`);
  rea = spawn(process.execPath, [
    REA_CLI, "mcp", "--http", "--host", HOST, "--port", String(MCP_PORT),
  ], {
    cwd: process.cwd(),
    stdio: "inherit",
    env: { ...process.env, MCP_HOST: HOST, MCP_PORT: String(MCP_PORT) },
  });

  rea.once("error", (error) => {
    console.error("Could not start REA CLI:", error);
    if (!stopping) process.exit(1);
  });

  rea.once("exit", (code, signal) => {
    ready = false;
    console.error(`REA process exited (code ${code}, signal ${signal}).`);
    if (!stopping) process.exit(1);
  });

  waitForPort(MCP_PORT, rea)
    .then(() => {
      if (!stopping && rea.exitCode === null && rea.signalCode === null) {
        ready = true;
        console.log(`REA MCP is ready on 127.0.0.1:${MCP_PORT}; public endpoint is /mcp/<secret>.`);
      }
    })
    .catch((error) => {
      console.error("REA MCP startup failed:", error.message);
      if (!stopping) process.exit(1);
    });
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  ready = false;
  console.log(`Received ${signal}; shutting down.`);
  server.close();
  if (rea && rea.exitCode === null && rea.signalCode === null) {
    rea.kill(signal === "SIGINT" ? "SIGINT" : "SIGTERM");
  }
  setTimeout(() => process.exit(0), 8_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
