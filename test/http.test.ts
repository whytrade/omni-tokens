import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createHttpServer, WORKER_STALE_MS } from "../src/http.ts";
import { silentLog } from "../src/log.ts";
import type { TabService } from "../src/tabs.ts";

const page = fileURLToPath(new URL("../web/index.html", import.meta.url));
const skill = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url));
let clock = 1_000_000_000;
let lastTickAt = clock;
let base: string;
let close: () => void;

before(async () => {
  const server = createHttpServer({
    tabs: {} as TabService,
    info: { chainId: 31337, escrow: "0x", sink: "0x", closeTimeoutSeconds: 1, markupBps: 10_000n, minTabMicros: 1n, maxTabMicros: 2n, publicUrl: "" },
    files: {
      "/": { path: page, type: "text/html; charset=utf-8" },
      "/skill.md": { path: skill, type: "text/markdown; charset=utf-8" },
    },
    corsOrigins: [],
    log: silentLog,
    now: () => clock,
    lastTickAt: () => lastTickAt,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
after(() => close());

describe("http", () => {
  it("serves the page with a policy that blocks framing and allows only its own script", async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const csp = response.headers.get("content-security-policy") ?? "";
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /connect-src 'self'/);
    // The policy must allow exactly the page's inline script, or the page stops working.
    const html = readFileSync(page, "utf8");
    const script = html.slice(html.lastIndexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
    const hash = createHash("sha256").update(script, "utf8").digest("base64");
    assert.match(csp, new RegExp(`script-src 'sha256-${hash.replace(/[+/]/g, "\\$&")}'(;|$)`));
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  });

  it("marks other files nosniff without the page policy", async () => {
    const response = await fetch(`${base}/skill.md`);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-security-policy"), null);
  });

  it("reports unhealthy once the worker stops finishing passes", async () => {
    lastTickAt = clock - 5_000;
    let response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);

    lastTickAt = clock - WORKER_STALE_MS - 1;
    response = await fetch(`${base}/health`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).ok, false);
  });
});
