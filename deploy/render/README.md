# REA MCP gateway on Render

This deploys REA's documented Streamable HTTP MCP transport behind Render's HTTPS endpoint. The REA listener stays bound to loopback and is not exposed directly.

## Deploy

1. In Render, choose **New → Blueprint** and connect `dev-app-craft/rea`.
2. Select branch `deploy/render-mcp` and let Render read the root `render.yaml`.
3. Create the service. Render generates `MCP_PATH_TOKEN`; do not publish or share it.
4. Wait for `/healthz` to return HTTP 200. The service URL is shown in the Render dashboard.
5. Convert the generated token to a URL-safe path token using Node.js:
   `node -e "console.log(Buffer.from(process.argv[1], 'base64').toString('base64url'))" 'PASTE_MCP_PATH_TOKEN_HERE'`
6. In Code ML AI, add the MCP server URL: `https://YOUR-SERVICE.onrender.com/mcp/URL_SAFE_TOKEN`.

Treat the complete URL as a password. Anyone who obtains it can use the MCP endpoint. Rotate `MCP_PATH_TOKEN` in Render if it is exposed, then update the connector URL.

## Runtime and limits

- The build installs the exact `rea-agents@7.0.0` production dependency. Startup invokes its installed `scripts/rea.mjs` entrypoint directly with Node.js; it does not run `npx` or download packages during service startup.
- REA starts with its documented Streamable HTTP transport on loopback. The gateway proxies the tokenized public route to REA's `/mcp` endpoint.
- Render Free services may spin down after inactivity; the first request after idle can be slow.
- REA runs on Render's remote filesystem. It cannot inspect files, applications, binaries, or processes that exist only on your phone or PC. Supported artifacts must be made available to the remote environment.
- Provider-specific capabilities depend on the tools and operating-system integrations available in the Render container. MCP connectivity does not guarantee every REA analysis family is usable there.
- The Free filesystem is ephemeral; do not rely on it for durable evidence or uploaded project storage.


## Temporary project intake portal

The same service now exposes a token-protected browser portal at:

`https://YOUR-SERVICE.onrender.com/portal/URL_SAFE_TOKEN`

The portal can stage:
- GitHub repositories (public; private repositories require a read-only fine-grained token entered for that request)
- ZIP source projects
- APK/AAB archives (original artifact retained and archive contents inventoried)
- EXE, DLL and other individual binary files (staged only; never executed)

The portal returns the absolute workspace path. Paste that path into Code ML AI and ask REA to analyze it with the relevant tool. For JavaScript projects, use `analyze_javascript_application`. APK analysis uses `inspect_android_package` when the JADX/JDK prerequisites are configured. Native binary reverse engineering still requires a configured provider such as Ghidra, Hopper, IDA or Kuna; the portal does not install or emulate those tools.

### Intake limits and safety

- Maximum incoming archive/upload: 100 MiB.
- Maximum expanded archive size: 250 MiB and 10,000 files.
- Archive extraction rejects path traversal, symbolic links, special files and extreme compression ratios.
- Uploaded APK/EXE/DLL files are not executed.
- Workspaces are temporary under the instance temp directory and are expired after approximately 2 hours. Render Free instances can restart or sleep; the filesystem is ephemeral. Export results before the instance restarts.
- Private GitHub tokens are used only for the archive request and are not written into workspace metadata or application logs. Use a fine-grained read-only token and revoke it after use.
- The portal URL contains the same secret as the MCP URL. Treat it as a password; do not share screenshots containing it.

This is an intake and workspace-staging layer, not a claim that every optional reverse-engineering provider is installed. Provider readiness must be checked separately before binary decompilation.
