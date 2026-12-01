# Docker

The image runs `und serve` by default (see [serve.md](serve.md)); every other `und` command
works as the container command.

```sh
docker build -t und-agentic-browser .
docker run --rm -p 9222:9222 -e UND_SERVE_TOKEN="$(openssl rand -hex 24)" und-agentic-browser
docker run --rm und-agentic-browser fetch https://example.com --dump snapshot
docker run --rm -p 8931:8931 -e UND_MCP_TOKEN="$(openssl rand -hex 24)" und-agentic-browser mcp --http --host 0.0.0.0
```

The MCP server listens on 127.0.0.1 by default, which a published port cannot reach: pass
`--host 0.0.0.0` inside the container, and always set a token (`UND_MCP_TOKEN` or `--token`;
without one a random token is generated and printed in the container log). Clients connect to
`http://<docker-host>:8931/mcp` with `Authorization: Bearer <token>`. Publish the port on
loopback only (`-p 127.0.0.1:8931:8931`) unless other machines must reach it.

- Base image pinned by digest (`node:22-slim@sha256:…`, override with `--build-arg NODE_IMAGE=…`);
  Dependabot (`.github/dependabot.yml`) proposes digest, GitHub Actions SHA and npm updates.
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

## Status

The image was **not built locally**: Docker Desktop's engine was not running on the
development machine (`docker info` could not reach `dockerDesktopLinuxEngine`). The job
below builds and smoke-tests it in CI.

## Proposed CI job (for `.github/workflows/ci.yml`)

```yaml
  docker:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - name: Build image
        uses: docker/build-push-action@v6
        with:
          context: .
          load: true
          push: false
          tags: und-agentic-browser:ci
          cache-from: type=gha
          cache-to: type=gha,mode=max
      - name: CLI works in the image
        run: |
          docker run --rm und-agentic-browser:ci --version
          docker run --rm und-agentic-browser:ci doctor
      - name: serve refuses to start without a token
        run: |
          if docker run --rm und-agentic-browser:ci serve; then echo "expected failure"; exit 1; fi
      - name: serve smoke test (healthcheck, token, CDP over WebSocket)
        run: |
          TOKEN=$(openssl rand -hex 24)
          docker run -d --name und -p 9222:9222 -e UND_SERVE_TOKEN=$TOKEN und-agentic-browser:ci
          for i in $(seq 1 30); do
            [ "$(docker inspect -f '{{.State.Health.Status}}' und)" = healthy ] && break; sleep 2
          done
          docker inspect -f '{{.State.Health.Status}}' und | grep -q healthy
          test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:9222/json/version)" = 401
          curl -sf -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9222/json/version | tee /dev/stderr | grep -q und-agentic-browser
          npm init -y >/dev/null && npm install --no-save puppeteer-core@25
          node -e "
            const p = require('puppeteer-core');
            (async () => {
              const b = await p.connect({ browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser?token=$TOKEN' });
              const page = await b.newPage();
              await page.goto('https://example.com');
              console.log(await page.title());
              await page.goto('http://169.254.169.254/').then(() => { throw new Error('metadata IP reachable'); }, (e) => console.log('blocked:', e.message));
              await b.disconnect();
            })().catch((e) => { console.error(e); process.exit(1); });
          "
      - name: Logs
        if: always()
        run: docker logs und || true
```
