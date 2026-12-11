import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { extract, readMarkdown } from "../extract.mjs";
import {
  HYBRID_HUGE_HTML_BYTES,
  HYBRID_SHORT_UTF16,
  hybridMarkdown,
  readCapturedHtml,
  rewriteRawTables,
} from "./hybrid-reader.mjs";

const ARTICLE = `<html><head><title>GitHub REST</title></head><body>
<nav>skip to content sign in</nav>
<article>
<h1>Getting started</h1>
<p>Use the REST API to call GitHub.</p>
<pre><code>curl -s https://api.github.com/zen</code></pre>
<p>Authenticate with a token.</p>
</article>
<footer>all rights reserved privacy policy</footer>
</body></html>`;

const PRICING = `<html><body><article>
<h1>Pricing</h1>
<p>Plans for teams that ship agents every week and need a clear price.</p>
<table><thead><tr><th>Plan</th><th>Price</th></tr></thead>
<tbody><tr><td>Starter</td><td>$49</td></tr><tr><td>Scale</td><td>$499</td></tr></tbody></table>
</article></body></html>`;

const COLSPAN = `<html><body><article>
<p>Plans for teams that ship agents every week and need a clear price.</p>
<table><tr><th colspan="2">Plan</th></tr><tr><td>Starter</td><td>$49</td></tr><tr><td>Scale</td><td>$499</td></tr></table>
</article></body></html>`;

function giantSpec() {
  const links = Array.from({ length: 9000 }, (_, i) => `<li><a href="/s/${i}">Section ${i} title words here</a></li>`).join("");
  return `<!doctype html><html><head><title>RFC 9110</title></head><body><header><nav>${links}</nav></header><main><h1>HTTP Semantics</h1><p>Abstract</p><p>Status of This Memo</p><div><h2>6.4. Content Negotiation</h2><p>This short middle section is the only prose.</p></div></main></body></html>`;
}

async function withFetch(fn, fetchImpl) {
  const previous = globalThis.__SAMEDAYDESK_EXTRACT_FETCH__;
  globalThis.__SAMEDAYDESK_EXTRACT_FETCH__ = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.__SAMEDAYDESK_EXTRACT_FETCH__ = previous;
  }
}

test("defuddle options disable its own network and async extractors", async () => {
  let seen;
  await hybridMarkdown("<p>Hello from the article body for the option check.</p>", {
    baseUrl: "https://docs.example/start",
    defuddleImpl: async (_doc, url, options) => {
      seen = { url, options };
      return { content: "Hello from the article body for the option check." };
    },
  });
  assert.equal(seen.url, "https://docs.example/start");
  assert.equal(seen.options.markdown, true);
  assert.equal(seen.options.useAsync, false);
  await assert.rejects(seen.options.fetch(), { code: "defuddle_fetch_blocked" });
});

test("normal article and GitHub-style docs stay under 40K and drop chrome", async () => {
  const previous = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => {
    fetches += 1;
    throw new Error("network");
  };
  try {
    const article = await hybridMarkdown(ARTICLE, { baseUrl: "https://docs.github.com/en/rest/getting-started" });
    assert.equal(article.engine, "defuddle");
    assert.equal(article.truncated, false);
    assert.ok(article.markdown.length < 40_000);
    assert.match(article.markdown, /Use the REST API to call GitHub/);
    assert.match(article.markdown, /```[\s\S]*curl -s https:\/\/api\.github\.com\/zen/);
    assert.doesNotMatch(article.markdown, /skip to content|all rights reserved|privacy policy/i);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = previous;
  }
});

test("giant HTML with a short Defuddle slice uses Readability and stays under 40K", { timeout: 60_000 }, async () => {
  const html = giantSpec();
  assert.ok(Buffer.byteLength(html) > HYBRID_HUGE_HTML_BYTES);
  const result = await hybridMarkdown(html, { baseUrl: "https://www.rfc-editor.org/rfc/rfc9110.html" });
  assert.equal(result.engine, "readability");
  assert.equal(result.reason, "short-on-huge");
  assert.ok(result.markdown.length < HYBRID_SHORT_UTF16);
  assert.ok(result.markdown.length <= 40_000);
  assert.match(result.markdown, /6\.4\. Content Negotiation/);
  assert.doesNotMatch(result.markdown, /Abstract/);
});

test("short Defuddle output on a huge page is clipped from the start", async () => {
  const body = `FRONT ${"x".repeat(50_000)}`;
  const result = await hybridMarkdown("<p>ignored</p>", {
    htmlBytes: HYBRID_HUGE_HTML_BYTES + 1,
    maxChars: 40_000,
    defuddleImpl: async () => ({ content: "middle only" }),
    readabilityImpl: async () => body,
  });
  assert.equal(result.reason, "short-on-huge");
  assert.equal(result.engine, "readability");
  assert.equal(result.markdown.length, 40_000);
  assert.equal(result.truncated, true);
  assert.equal(result.markdown.startsWith("FRONT "), true);
});

test("a raw Defuddle table is converted with turndown-gfm", async () => {
  const raw = "Plans for teams that ship agents every week and need a clear price.\n\n<table><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Starter</td><td>$49</td></tr><tr><td>Scale</td><td>$499</td></tr></tbody></table>";
  const rewritten = rewriteRawTables(raw);
  assert.equal(rewritten.changed, true);
  assert.doesNotMatch(rewritten.markdown, /<table/i);
  assert.match(rewritten.markdown, /Starter/);
  assert.match(rewritten.markdown, /Scale/);
  assert.match(rewritten.markdown, /\|/);

  const live = await hybridMarkdown(COLSPAN, { baseUrl: "https://apify.com/pricing" });
  assert.equal(live.engine, "defuddle");
  assert.equal(live.reason, "raw-table");
  assert.doesNotMatch(live.markdown, /<table/i);
  assert.match(live.markdown, /Starter/);
  assert.match(live.markdown, /\$49/);
});

test("a Defuddle throw or empty result falls back to Readability", async () => {
  const thrown = await hybridMarkdown("<html><body><p>Access denied</p></body></html>", {
    baseUrl: "https://denied.example/",
    defuddleImpl: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(thrown.engine, "readability");
  assert.equal(thrown.reason, "throw");
  assert.match(thrown.markdown, /Access denied/);

  const empty = await hybridMarkdown("<html><body><p>Access denied</p></body></html>", {
    baseUrl: "https://denied.example/empty",
    defuddleImpl: async () => ({ content: "" }),
  });
  assert.equal(empty.engine, "readability");
  assert.equal(empty.reason, "empty");
  assert.match(empty.markdown, /Access denied/);
});

test("paid read and extract publish Defuddle prose and keep span tables native", async () => {
  await withFetch(async () => {
    const read = await readMarkdown("https://docs.example/rest");
    assert.match(read.markdown, /```[\s\S]*curl -s https:\/\/api\.github\.com\/zen/);
    assert.doesNotMatch(read.markdown, /skip to content|all rights reserved/i);
    assert.equal(read.truncated, false);
    assert.ok(read.markdown.length <= 40_000);

    const extracted = await extract("https://docs.example/rest");
    assert.match(extracted.text, /REST API/);
    assert.doesNotMatch(extracted.text, /skip to content|all rights reserved/i);

    const pricing = await readMarkdown("https://shop.example/pricing");
    assert.doesNotMatch(pricing.markdown, /<table/i);
    assert.match(pricing.markdown, /Starter/);
    assert.match(pricing.markdown, /\|/);

    const spanned = await readMarkdown("https://shop.example/spans");
    assert.match(spanned.markdown, /colspan="2"/);
    assert.match(spanned.markdown, /Starter/);
  }, async (url) => {
    const target = String(url);
    const html = target.includes("/pricing") ? PRICING : (target.includes("/spans") ? COLSPAN : ARTICLE);
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  });
});

test("try routes call the same read and extract handlers", () => {
  const server = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.match(server, /app\.get\(\[KEYLESS_TRIAL_READ_PATH, KEYLESS_TRIAL_EXTRACT_PATH\]/);
  assert.match(server, /return serveExtract\(req, res\)/);
  assert.match(server, /return serveRead\(req, res\)/);
  assert.match(server, /await extract\(/);
  assert.match(server, /await readMarkdown\(/);
});

test("a 50ms remaining budget stays on the legacy converter", async () => {
  const result = await readCapturedHtml("<html><body><p>hello</p></body></html>", {
    maxChars: 40_000,
    baseUrl: "https://ok.example/",
    deadline: performance.now() + 50,
    legacyConvert: () => ({ markdown: "hello", omitted: false, wordCount: 1 }),
  });
  assert.equal(result.engine, "legacy");
  assert.equal(result.reason, "tight-budget");
  assert.equal(result.markdown, "hello");
});

test("a huge body on a short deadline does not start Defuddle", async () => {
  const html = `<body>${"x".repeat(HYBRID_HUGE_HTML_BYTES + 1)}</body>`;
  let defuddleCalls = 0;
  const result = await readCapturedHtml(html, {
    maxChars: 40_000,
    baseUrl: "https://oversize.example/",
    htmlBytes: Buffer.byteLength(html),
    deadline: performance.now() + 300,
    legacyConvert: () => ({ markdown: "xxxx", omitted: false, wordCount: 1 }),
    defuddleImpl: async () => {
      defuddleCalls += 1;
      return { content: "should not run" };
    },
  });
  assert.equal(defuddleCalls, 0);
  assert.equal(result.engine, "legacy");
  assert.equal(result.reason, "tight-budget");
  assert.equal(result.markdown, "xxxx");
});

test("readCapturedHtml keeps the legacy floor when both engines return nothing", async () => {
  const result = await readCapturedHtml("<p>before</p><script>hidden</script><p>after</p>", {
    maxChars: 40_000,
    baseUrl: "https://example.com/page",
    legacyConvert: () => ({ markdown: "before\n\nafter", omitted: false, wordCount: 2 }),
    defuddleImpl: async () => ({ content: "" }),
    readabilityImpl: async () => "",
  });
  assert.equal(result.engine, "legacy");
  assert.equal(result.markdown, "before\n\nafter");
});
