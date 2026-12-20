// `gazette dev <input> [--port]` — build the static target, serve it, and
// rebuild + live-reload on changes to the Markdown, bib, figures, or theme.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import sirv from "sirv";
import chokidar from "chokidar";
import { loadConfig } from "../config.js";
import { buildCommand } from "./build.js";
import { isLoopbackHost } from "../render/headless.js";

const RELOAD_PATH = "/__gazette_reload";
// A constant with no interpolated values, so it needs no escaping. If this ever
// embeds an author-controlled value, route it through jsonForScript
// (src/render/inline-script.js) — every value put into an inline <script> does.
const RELOAD_SNIPPET = `
<script>
(() => {
  const es = new EventSource("${RELOAD_PATH}");
  es.onmessage = (e) => { if (e.data === "reload") location.reload(); };
})();
</script>`;

export async function devCommand(input, cli) {
  // dev:true redirects outBase to <root>/.gazette-cache/dev so the live-reload
  // loop (which injects an EventSource script into index.html) never writes to
  // dist/. The build command below is invoked with the same dev:true flag.
  const config = loadConfig(input, { ...cli, target: "static", dev: true });
  const outDir = path.join(config.outBase, "static");
  const port = Number(cli.port || 8080);

  // Returns true on a successful build, false on failure. On failure the error
  // is logged and the previous good output is left in place, so an open page
  // keeps showing the last build rather than reloading to a broken one.
  async function rebuild() {
    try {
      await buildCommand(input, { ...cli, target: "static", dev: true });
      // Inject the live-reload client into the served page.
      const indexPath = path.join(outDir, "index.html");
      let html = fs.readFileSync(indexPath, "utf8");
      if (!html.includes(RELOAD_PATH)) {
        html = html.replace("</body>", () => `${RELOAD_SNIPPET}\n</body>`);
        fs.writeFileSync(indexPath, html);
      }
      return true;
    } catch (err) {
      console.error(`gazette dev: build failed — ${err.message}`);
      return false;
    }
  }

  // Don't start serving if the very first build fails — there is nothing to
  // serve, and exiting non-zero makes the failure obvious in scripts.
  if (!(await rebuild())) {
    process.exitCode = 1;
    return;
  }

  const clients = new Set();
  const serve = sirv(outDir, { dev: true, etag: true });
  const server = http.createServer((req, res) => {
    // Reject any request whose Host isn't this loopback server, before touching
    // the SSE endpoint or sirv. Without this a malicious website open in the
    // browser could rebind its own domain to 127.0.0.1 and read the draft (and
    // its data/PDF) from the dev server. See isLoopbackHost.
    if (!isLoopbackHost(req, port)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("gazette dev: unexpected Host header");
      return;
    }
    if (req.url === RELOAD_PATH) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    serve(req, res);
  });

  let watcher = null;

  // A port already in use (or any other listen error) should fail with a helpful
  // message, not an uncaught stack trace.
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`gazette dev: port ${port} is already in use — pick another with --port <n>`);
    } else {
      console.error(`gazette dev: server error — ${err.message}`);
    }
    if (watcher) watcher.close();
    process.exitCode = 1;
  });

  // Bind to loopback only: the dev server has no access control and serves the
  // built site (plus a live-reload SSE endpoint), so it must not be reachable
  // from the LAN. The headless snapshot/pdf server (headless.js) binds 127.0.0.1
  // for the same reason.
  server.listen(port, "127.0.0.1", () => {
    console.log(`gazette dev: serving ${path.relative(process.cwd(), outDir)} at http://localhost:${port}`);
    console.log("gazette dev: watching for changes (Ctrl+C to stop)");
  });

  const watchPaths = [config.entry, config.bibPath, config.figuresDir, config.dataDir];
  if (config.themeDir) watchPaths.push(config.themeDir);
  watcher = chokidar.watch(watchPaths.filter(Boolean), { ignoreInitial: true });
  let timer = null;
  watcher.on("all", () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      console.log("gazette dev: change detected, rebuilding…");
      // Only reload open pages when the rebuild succeeded; on failure they keep
      // showing the last good build.
      if (await rebuild()) {
        for (const res of clients) res.write("data: reload\n\n");
      }
    }, 120);
  });
}
