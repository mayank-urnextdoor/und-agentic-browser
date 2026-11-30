#!/bin/sh
# und container entrypoint: every argument goes to the und CLI.
#   docker run ... und-agentic-browser serve          (default)
#   docker run ... und-agentic-browser mcp --http     (when the MCP server is installed)
#   docker run ... und-agentic-browser fetch https://example.com
set -e
exec node /app/dist/cli/bin.js "$@"
