// Shared headless-Chrome engine. Both the raster fallback snapshots
// (`src/render/snapshots.js`) and the `pdf` target (`src/render/target-pdf.js`)
// sit on top of this: launch a browser, load some HTML, capture a PNG or a PDF.
//
// puppeteer is an OPTIONAL dependency and is imported lazily, so ordinary
// `static` builds — and `npm install` on machines that never render a PDF or
// regenerate fallbacks — don't pay for a bundled Chromium.
import http from "node:http";
import sirv from "sirv";

// Lazy-load puppeteer with a helpful message if it isn't installed.
async function loadPuppeteer() {
  try {
    return (await import("puppeteer")).default;
  } catch {
    throw new Error(
      "this step needs headless Chrome (puppeteer), which is not installed.\n" +
        "  Install it with:  npm install puppeteer"
    );
  }
}

// Launch a browser, hand it to `fn`, and always close it. Returns fn's result.
//
// Chrome runs with its normal sandbox: building someone else's document means
// running its component code (and, for the PDF, its raw HTML) in this browser, so
// the sandbox is a real boundary worth keeping. `--no-sandbox` is opt-in via
// GAZETTE_CHROME_NO_SANDBOX=1, which is needed when running as root in Docker or
// some CI containers. If launching fails with the sandbox on, we rethrow with
// guidance rather than silently dropping it.
export async function withBrowser(fn) {
  const puppeteer = await loadPuppeteer();
  const noSandbox = process.env.GAZETTE_CHROME_NO_SANDBOX === "1";
  const args = ["--disable-dev-shm-usage"];
  if (noSandbox) args.push("--no-sandbox");
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true, args });
  } catch (err) {
    if (!noSandbox) {
      throw new Error(
        "Chrome failed to start with its sandbox (common when running as root in a " +
          "container). If you trust this document, set GAZETTE_CHROME_NO_SANDBOX=1.\n" +
          `  (underlying error: ${err.message})`
      );
    }
    throw err;
  }
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

// A loopback hostname: localhost, the whole 127.0.0.0/8 block, or IPv6 ::1.
function isLoopbackHostname(hostname) {
  const h = String(hostname).toLowerCase();
  if (h === "localhost" || h === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

// Decide whether the headless page may issue a request to `url`, given the
// gazette server's own `origin` (e.g. "http://127.0.0.1:54321") and whether
// remote http(s) is allowed. Returns true to allow.
//   - the server's own origin, and data:/blob: URLs: always allowed;
//   - file: and any non-http(s) scheme: always blocked;
//   - any OTHER loopback origin (a different port, 127.x, localhost, ::1):
//     blocked — this is what stops a page reaching a local dev/admin server;
//   - other http(s) hosts: per `allowRemote`.
function requestAllowed(url, origin, allowRemote) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === "data:" || u.protocol === "blob:") return true;
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.origin === origin) return true;
  if (isLoopbackHostname(u.hostname)) return false;
  return !!allowRemote;
}

// Install request interception on `page` enforcing requestAllowed. `onBlock(url)`
// (optional) is called for each blocked request, so the caller can warn. Must be
// called before navigating the page.
export async function restrictRequests(page, { origin, allowRemote = false, onBlock } = {}) {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const url = req.url();
    if (requestAllowed(url, origin, allowRemote)) {
      req.continue().catch(() => {});
    } else {
      if (onBlock) onBlock(url);
      req.abort().catch(() => {});
    }
  });
}

// Only serve a request whose Host header names this loopback server exactly:
// localhost:<port>, 127.0.0.1:<port>, or [::1]:<port>. A mismatch is a sign of
// DNS rebinding (a foreign domain re-pointed at 127.0.0.1) and gets nothing.
export function isLoopbackHost(req, port) {
  const host = String((req.headers && req.headers.host) || "").toLowerCase();
  return (
    host === `localhost:${port}` ||
    host === `127.0.0.1:${port}` ||
    host === `[::1]:${port}`
  );
}

// Serve a directory over http on an ephemeral port for the browser to load.
// Using a real origin (rather than file://) means same-origin `fetch()` of the
// figures' JSON datasets and ES-module imports behave exactly as on the live
// page. Returns { origin, close }. The Host-header check costs nothing on this
// short-lived random-port server but keeps it consistent with `gazette dev`.
export async function serveDir(dir) {
  const handler = sirv(dir, { dev: true, etag: false });
  let port;
  const server = http.createServer((req, res) => {
    if (!isLoopbackHost(req, port)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("gazette: unexpected Host header");
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  ({ port } = server.address());
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Screenshot one element (by CSS selector) after waiting for the hydration
// signal and web fonts to settle. `deviceScaleFactor` controls the raster
// density (2 → a crisp 2× image). Returns { ok: true, png } on success, or
// { ok: false } if the harness reported the figure failed to render
// (data-error="1") — the caller then records the collected page messages and
// carries on, instead of blocking on the 15 s timeout.
export async function snapshotElement(page, url, selector, { width, deviceScaleFactor = 2 } = {}) {
  await page.setViewport({ width: Math.ceil(width) + 64, height: 1024, deviceScaleFactor });
  // `networkidle0` (no in-flight requests for 500ms) lets async resources a
  // component fetches after render() — e.g. a tiled canvas/WebGL map's tiles —
  // finish arriving before we capture, without a fixed sleep.
  await page.goto(url, { waitUntil: "networkidle0" });
  // The harness sets data-hydrated="1" once render() has resolved, or
  // data-error="1" if it threw — wait for either so a failure surfaces at once.
  await page.waitForSelector(`${selector}[data-hydrated="1"], ${selector}[data-error="1"]`, {
    timeout: 15000,
  });
  const errored = await page
    .$eval(selector, (el) => el.dataset.error === "1")
    .catch(() => false);
  if (errored) return { ok: false };
  await page.evaluate(() => document.fonts && document.fonts.ready);
  // Let the final paint flush: two rAFs guarantee we're past the frame that
  // committed the last canvas/layout draw before screenshotting.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  // Extra safety margin for late async draws (e.g. a map's last tiles) that
  // can land just after network-idle; cheap insurance against a blank capture.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const handle = await page.$(selector);
  if (!handle) throw new Error(`snapshot: element not found: ${selector}`);
  const png = await handle.screenshot({ type: "png" });
  return { ok: true, png };
}

// Print a loaded page to a PDF buffer. `restrict` ({ origin, allowRemote,
// onBlock }), when given, is applied before navigation so the printed page is
// held to the same request rules as any other (blocking file: and foreign
// loopback origins, which is the second layer behind serving over http).
export async function printPdf(page, url, restrict) {
  if (restrict) await restrictRequests(page, restrict);
  await page.goto(url, { waitUntil: "load" });
  await page.evaluate(() => document.fonts && document.fonts.ready);
  return page.pdf({ printBackground: true, preferCSSPageSize: true });
}
