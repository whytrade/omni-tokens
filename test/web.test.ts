import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

/**
 * Runs web/index.html's script against a tiny fake DOM and wallet. The fake
 * records every string handed to innerHTML, which a browser would parse as HTML.
 */
const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const script = html.slice(html.lastIndexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
const EVIL = "<img src=x onerror=alert(1)>";
const TIMEOUT = 86_400;
const CLOSE_REQUESTED_AT = 1_765_584_000n;
const ESCROW = "0x" + "e5".padStart(40, "0");
const TOKEN = "0x" + "c1".padStart(40, "0");

class Text {
  data: string;
  constructor(text: unknown) { this.data = String(text); }
  get textContent() { return this.data; }
}

class El {
  tagName: string;
  children: (El | Text)[] = [];
  style: Record<string, string> = {};
  className = "";
  hidden = false;
  disabled = false;
  html: string[];
  private ownValue: string | undefined;
  constructor(tag: string, html: string[]) { this.tagName = tag.toUpperCase(); this.html = html; }
  append(...nodes: unknown[]) { for (const n of nodes) this.children.push(n instanceof El || n instanceof Text ? n : new Text(n)); }
  replaceChildren(...nodes: unknown[]) { this.children = []; this.append(...nodes); }
  get lastElementChild() { return [...this.children].reverse().find((c) => c instanceof El); }
  get textContent(): string { return this.children.map((c) => c.textContent).join(""); }
  set textContent(text: string) { this.children = [new Text(text)]; }
  set innerHTML(markup: string) {
    this.html.push(markup);
    this.children = [new Text(markup.replace(/<[^>]*>/g, "")), new El("div", this.html)];
  }
  get value(): string | undefined { return this.ownValue ?? this.children.find((c): c is El => c instanceof El && c.value !== undefined)?.value; }
  set value(v: string | undefined) { this.ownValue = v; }
  scrollIntoView() {}
  all(): El[] { return [this, ...this.children.flatMap((c) => (c instanceof El ? c.all() : []))]; }
  buttons() { return this.all().filter((e) => e.tagName === "BUTTON").map((b) => b.textContent); }
}

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");

function loadPage() {
  const parsedHtml: string[] = [];
  const els: Record<string, El> = { amount: Object.assign(new El("input", parsedHtml), { value: "" }) };
  const state = { clock: Date.parse("2026-12-13T00:00:00Z"), chainNow: CLOSE_REQUESTED_AT + 3600n, sleeps: 0, frozen: false };
  const provider = {
    async request({ method, params }: { method: string; params: any[] }) {
      if (method === "eth_requestAccounts") return ["0x" + "aa".padStart(40, "0")];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "eth_getBlockByNumber") return { timestamp: "0x" + state.chainNow.toString(16) };
      if (method === "eth_call" && params[0].data.startsWith("0xd0587953")) {
        return "0x" + word(0xaa) + word(0xc1) + word(CLOSE_REQUESTED_AT) + word(0) + word(10n ** 18n) + word(0);
      }
      if (method === "eth_call") return "0x" + word(10n ** 30n);
      if (method === "eth_getTransactionReceipt") return null;
      throw new Error(`unexpected ${method}`);
    },
  };
  const responses: Record<string, unknown> = {
    "/api/config": {
      chainId: 31337, escrow: ESCROW, sink: "0x000000000000000000000000000000000000dead", closeTimeoutSeconds: TIMEOUT,
      markupBps: 12000, minTabUsd: "1", maxTabUsd: "100", tokens: [{ address: TOKEN, symbol: EVIL, decimals: 18, priceUsd: "1" }],
    },
    "/api/tabs": {
      tabs: [{
        id: "0x" + "1".repeat(64), token: { address: TOKEN, symbol: EVIL, decimals: 18 }, state: "active", closeRequested: true, claimed: true,
        keyHint: "abcd", locked: "1000000000000000000", charged: "0", refunded: null, limitUsd: "10", usageUsd: "1", note: EVIL,
      }],
    },
  };
  const context: any = {
    document: { getElementById: (id: string) => (els[id] ??= new El("div", parsedHtml)), createElement: (tag: string) => new El(tag, parsedHtml) },
    Option: class extends El { constructor(text: string, value: string) { super("option", parsedHtml); this.textContent = text; this.value = value; } },
    window: { ethereum: provider, addEventListener() {}, dispatchEvent() {} },
    location: { reload() {} },
    navigator: {},
    crypto: globalThis.crypto,
    TextEncoder,
    Date: class extends Date { static now() { return state.clock; } },
    fetch: async (path: string) => ({ ok: true, json: async () => responses[path.split("?")[0]] ?? { limitUsd: "10", capped: false, belowMinimum: false } }),
    // Time only moves when the page waits, so a 10-minute wait runs instantly.
    setTimeout: (run: () => void, ms: number) => { state.sleeps++; state.clock += ms; if (!state.frozen) setImmediate(run); return 0; },
    clearTimeout() {},
    setInterval() {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(script, context);
  return { context, els, parsedHtml, state };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("web page", () => {
  it("shows on-chain token symbols and server notes as text, never as HTML", async () => {
    const page = loadPage();
    await settle();
    page.els.amount.value = "1";
    await page.context.connect();
    await settle();
    assert.deepEqual(page.parsedHtml.filter((markup) => markup.includes(EVIL)), []);
    assert.ok(page.els.tabs.textContent.includes(EVIL));
    assert.ok(page.els.quote.textContent.length > 0);
  });

  it("offers force release only once the escrow's close timeout has passed", async () => {
    const page = loadPage();
    await settle();
    await page.context.connect();
    await settle();
    assert.deepEqual(page.els.tabs.buttons(), []);
    assert.match(page.els.tabs.textContent, /force release after/);
    page.state.chainNow = CLOSE_REQUESTED_AT + BigInt(TIMEOUT);
    await page.context.loadTabs();
    assert.deepEqual(page.els.tabs.buttons(), ["Force release"]);
  });

  it("stops waiting for a transaction that never confirms", async () => {
    const page = loadPage();
    await settle();
    await page.context.connect();
    await settle();
    page.state.sleeps = 0;
    const start = page.state.clock;
    let done = false;
    const outcome = await Promise.race([
      page.context.receipt("0x" + "ab".repeat(32)).then(() => "confirmed", (error: Error) => error.message),
      new Promise<string>((resolve) => {
        const watch = () => (done ? undefined : page.state.sleeps > 2000 ? resolve("still polling") : setImmediate(watch));
        watch();
      }),
    ]);
    done = true;
    page.state.frozen = true;
    assert.match(outcome, /not confirmed after 10 minutes/);
    assert.ok(page.state.clock - start <= 11 * 60_000);
  });
});
