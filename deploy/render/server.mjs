import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 10000);
const MCP_PORT = Number(process.env.MCP_INTERNAL_PORT || 8765);
const REA_VERSION = process.env.REA_VERSION || "7.0.0";
const GENERATED_SECRET = process.env.MCP_PATH_TOKEN || "";
const PATH_TOKEN = Buffer.from(GENERATED_SECRET, "base64").toString("base64url");

if (Buffer.from(GENERATED_SECRET, "base64").length < 32 || !/^[A-Za-z0-9_-]{43}$/.test(PATH_TOKEN)) {
  throw new Error("MCP_PATH_TOKEN must be Render's generated base64 secret (at least 256 bits).");
}

const publicPath = `/mcp/${PATH_TOKEN}`;
let stopping = false;

function waitForPort(port, child, timeoutMs = 120_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (child.exitCode !== null) {
        reject(new Error(`REA exited during startup (code ${child.exitCode}).`));
        return;
      }
      const socket = connect({ host: HOST, port });
      socket.setTimeout(700);
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) {
          reject(new Error("Timed out waiting for the REA MCP listener."));
        } else {
          setTimeout(attempt, 400);
        }
      });
      socket.once("timeout", () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) {
          reject(new Error("Timed out waiting for the REA MCP listener."));
        } else {
          setTimeout(attempt, 400);
        }
      });
    };
    attempt();
  });
}

const rea = spawn(
  "npx",
  ["--yes", `rea-agents@${REA_VERSION}`, "mcp", "--http", "--host", HOST, "--port", String(MCP_PORT)],
  { stdio: ["ignore", "ignore", "pipe"], env: process.env },
);

rea.stderr.setEncoding("utf8");
rea.stderr.on("data", (chunk) => {
  for (const line of chunk.split("\n")) {
    if (line.trim()) process.stderr.write(`[REA] ${line}\n`);
  }
});

rea.once("error", (error) => {
  console.error("Could not start REA:", error);
  process.exitCode = 1;
});

await waitForPort(MCP_PORT, rea);

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://gateway.invalid");

  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("ok");
    return;
  }

  if (url.pathname !== publicPath) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("not found");
    return;
  }

  const headers = { ...req.headers };
  headers.host = `${HOST}:${MCP_PORT}`;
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
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`REA MCP gateway listening on port ${PORT}; public endpoint path is ${publicPath}`);
});

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`Received ${signal}; shutting down.`);
  server.close();
  rea.kill(signal === "SIGINT" ? "SIGINT" : "SIGTERM");
  setTimeout(() => process.exit(0), 8_000).unref();
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
