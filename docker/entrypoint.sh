#!/bin/sh
# und container entrypoint: every argument goes to the und CLI.
#   docker run ... und-agentic-browser serve          (default)
#   docker run ... und-agentic-browser mcp --http --host 0.0.0.0   (MCP over HTTP; set UND_MCP_TOKEN)
#   docker run ... und-agentic-browser fetch https://example.com
set -e
exec node /app/dist/cli/bin.js "$@"
