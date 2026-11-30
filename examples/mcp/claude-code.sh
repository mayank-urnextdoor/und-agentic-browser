#!/bin/sh
# Register und-agentic-browser with Claude Code (pick one).

# 1. Published package over stdio (user scope = all your projects).
claude mcp add --scope user und -- npx -y und-agentic-browser mcp

# 2. Local build (clone, `npm ci && npm run build`), with a few options.
claude mcp add und -- node /path/to/und-agentic-browser/dist/cli/bin.js mcp --snapshot-mode interactive --caps pdf

# 3. Streamable HTTP: start the server yourself, then point Claude Code at it.
#    export UND_MCP_TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")"
#    npx -y und-agentic-browser mcp --http --port 8931
claude mcp add --transport http und-http http://127.0.0.1:8931/mcp --header "Authorization: Bearer ${UND_MCP_TOKEN}"
