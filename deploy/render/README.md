# REA MCP gateway on Render

This deploys REA's documented Streamable HTTP MCP transport behind Render's HTTPS endpoint. The REA listener itself stays bound to loopback and is never exposed directly.

## Deploy

1. In Render, choose **New → Blueprint** and connect `dev-app-craft/rea`.
2. Select branch `deploy/render-mcp` and let Render read the root `render.yaml`.
3. Create the service. Render generates `MCP_PATH_TOKEN` (a base64 secret); do not publish or share it.
4. Wait for the service to become healthy. Its base URL is shown in the Render dashboard.
5. In Render's Shell (or any local Node.js terminal), convert the generated value to the URL-safe token with:
   `node -e "console.log(Buffer.from(process.argv[1], 'base64').toString('base64url'))" 'PASTE_MCP_PATH_TOKEN_HERE'`
6. In Code ML AI, add this MCP server URL (replace the host and token):
   `https://YOUR-SERVICE.onrender.com/mcp/URL_SAFE_TOKEN`

The token is a high-entropy secret embedded in the URL because some MCP connector forms accept only a server URL. Anyone who obtains the full URL can use the MCP endpoint; treat it like a password. Rotate `MCP_PATH_TOKEN` in Render if it is exposed, then update the connector URL.

## Important limits

- Render Free services may spin down after inactivity. The first request after idle can be slow while the service starts again.
- This service runs REA on Render's remote filesystem. It cannot inspect files, applications, binaries, or processes that exist only on your phone or PC. You must provide supported artifacts to the remote environment through a workflow that makes them available there.
- REA's provider-specific capabilities still depend on the tools and operating-system integrations available in the Render container. This deployment is primarily an MCP connectivity test and does not promise every REA analysis family will be ready.
- The service uses a single REA HTTP server instance and therefore shares its active analysis state between MCP clients. Do not expose the URL to other people.
- Render's filesystem is ephemeral on the Free plan; do not rely on it for durable evidence or uploaded project storage.

## Runtime

The gateway starts `rea-agents@7.0.0 mcp --http` on loopback and proxies only the tokenized public route to REA's `/mcp` endpoint. Render terminates public HTTPS. The health endpoint `/healthz` is intentionally public and reveals only whether the gateway process is up.
