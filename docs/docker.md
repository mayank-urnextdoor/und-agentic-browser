# Docker

The image runs `und serve` by default (see [serve.md](serve.md)); every other `und` command
works as the container command.

```sh
docker build -t und-agentic-browser .
docker run --rm -p 127.0.0.1:9222:9222 -e UND_SERVE_TOKEN="$(openssl rand -hex 24)" und-agentic-browser
docker run --rm und-agentic-browser fetch https://example.com --dump snapshot
docker run --rm -p 127.0.0.1:8931:8931 -e UND_MCP_TOKEN="$(openssl rand -hex 24)" und-agentic-browser mcp --http --host 0.0.0.0
```

The MCP server listens on 127.0.0.1 by default, which a published port cannot reach: pass
`--host 0.0.0.0` inside the container, and always set a token (`UND_MCP_TOKEN` or `--token`;
without one a random token is generated and printed in the container log). Clients connect to
`http://<docker-host>:8931/mcp` with `Authorization: Bearer <token>`. Publish the port on
loopback only (`-p 127.0.0.1:8931:8931`) unless other machines must reach it.

- Base image pinned by digest (`node:22-slim@sha256:…`, override with `--build-arg NODE_IMAGE=…`);
  Maintainers update the base image digest, GitHub Actions SHAs and npm dependencies by hand; no update bots run on this repository.
- Multi-stage: `node:22-slim` build stage (`npm ci`, `tsc`, `npm prune --omit=dev`), runtime
  stage with production `node_modules`, `dist`, and Playwright's Chromium build plus its apt
  dependencies (`playwright-core install --with-deps chromium`), matching the bundled
  playwright-core version.
- Runs as the unprivileged `und` user. No secrets in the image: the serve token is read from
  `UND_SERVE_TOKEN` at run time, and the image binds `0.0.0.0`, so without a token
  `und serve` refuses to start.
- `HEALTHCHECK` is mode-aware (it reads the container command): `und serve` is checked on its
  unauthenticated `/healthz` (`UND_SERVE_PORT`, default 9222; it reveals nothing but
  `{"status":"ok"}`), `und mcp --http` by an HTTP answer from `/mcp` on `--port` (default 8931;
  `401` without a token counts as alive), one-shot commands (`fetch`, `doctor`, ...) are always
  healthy. `UND_HEALTHCHECK_URL` overrides the probe.
- `tini` is PID 1 (`ENTRYPOINT ["/usr/bin/tini", "--", "und-entrypoint"]`): it forwards
  `SIGTERM` / `SIGINT` to `und` and reaps exited Chromium helper processes, which would
  otherwise accumulate as zombies. (With another image, `docker run --init` does the same.)
- Chromium's sandbox is off (`--no-sandbox`, Playwright's default); the container is the
  isolation boundary. Add `--memory`, `--cpus` and `--pids-limit` limits in production.
- When clients reach the container by a service name (`ws://und:9222`), allow that Host
  header: `-e UND_SERVE_ALLOW_HOSTS=und`.
- Persisting a Web Bot Auth identity: mount a volume at `/home/und/.config/und/identity`.
- `.dockerignore` is an allowlist (package files, `tsconfig*`, `src`, `docker`, `LICENSE`,
  `README.md`) and additionally excludes `.env*` and key files.

## Tested in CI

The `docker` job in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) builds the image on every push and pull request and smoke-tests it:

- `docker run --rm und-agentic-browser:ci --version` and `... doctor` (Chromium launches inside the container);
- `und serve` refuses to start on `0.0.0.0` without a token;
- with `UND_SERVE_TOKEN` set, the container becomes `healthy`, `/json/version` answers `401` without the token and identifies `und-agentic-browser` with it;
- Puppeteer connects over the WebSocket endpoint, loads `https://example.com`, and is refused `http://169.254.169.254/` (SSRF).

- `und mcp --http --host 0.0.0.0` with `UND_MCP_TOKEN` becomes `healthy` and answers `401` to a request without the token.

Run the serve checks locally:

```sh
docker build -t und-agentic-browser .
TOKEN=$(openssl rand -hex 24)
docker run -d --name und -p 127.0.0.1:9222:9222 -e UND_SERVE_TOKEN="$TOKEN" und-agentic-browser
docker inspect -f '{{.State.Health.Status}}' und                     # "healthy" after the first check (up to ~30 s)
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9222/json/version            # 401
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9222/json/version            # JSON with "und-serve"
docker rm -f und
```
