# Register und-agentic-browser with Claude Code on Windows (PowerShell).
# These are ALTERNATIVES: copy and run ONE line. Nothing below runs as is.
#
# The package is not on npm yet, so use a local build first:
#   git clone https://github.com/mayank-urnextdoor/und-agentic-browser; cd und-agentic-browser
#   npm ci; npm run build; npx playwright-core install chromium
# then replace C:\path\to\und-agentic-browser with the clone's full path.

# A. Local build, available in every project (user scope):
#   claude mcp add --scope user und -- node C:\path\to\und-agentic-browser\dist\cli\bin.js mcp

# B. Local build with a live view (watch the agent, approve actions, take over for CAPTCHAs/MFA;
#    the live view URL is printed in the MCP log and written to %LOCALAPPDATA%\und\cache\live\mcp-<pid>.url):
#   claude mcp add und -- node C:\path\to\und-agentic-browser\dist\cli\bin.js mcp --live --live-open

# C. Once the package is published to npm (npx is a .cmd script on Windows, so wrap it in cmd /c):
#   claude mcp add --scope user und -- cmd /c npx -y und-agentic-browser mcp

# D. Streamable HTTP: start the server yourself in another terminal, then point Claude Code at it.
#    $env:UND_MCP_TOKEN = node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
#    node C:\path\to\und-agentic-browser\dist\cli\bin.js mcp --http --port 8931
#   claude mcp add --transport http und-http http://127.0.0.1:8931/mcp --header "Authorization: Bearer $env:UND_MCP_TOKEN"
