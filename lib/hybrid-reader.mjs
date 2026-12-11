// Hybrid HTML to Markdown. Defuddle is the article parser. It does not fetch.
// Readability plus turndown-gfm is the fallback. The caller keeps the SSRF guard.

import { performance } from "node:perf_hooks";
import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { READ_MARKDOWN_MAX_CHARS } from "../extract-excerpt-budget.mjs";

export const HYBRID_SHORT_UTF16 = 8_000;
export const HYBRID_HUGE_HTML_BYTES = 500_000;
// Cold Defuddle is tens of milliseconds and slower on a busy machine.
// A shorter remaining budget stays on the historical converter so the
// 40ms and 50ms route deadlines still return a typed result.
export const HYBRID_MIN_BUDGET_MS = 150;
// RFC 9110 HTML is about 1.2 MB. Defuddle plus the Readability fallback took
// about 2.2s in the bake-off. A shorter remaining budget stays on the
// historical converter so a truncated 3 MB body still returns inside a
// few hundred milliseconds.
export const HYBRID_HUGE_PARSE_BUDGET_MS = 3_000;

function budgetTooTight(deadline) {
  return deadline != null && deadline - performance.now() < HYBRID_MIN_BUDGET_MS;
}

function hugeParseTooTight(deadline, htmlBytes) {
  return htmlBytes > HYBRID_HUGE_HTML_BYTES
    && deadline != null
    && deadline - performance.now() < HYBRID_HUGE_PARSE_BUDGET_MS;
}

function assertDeadline(deadline) {
  if (deadline != null && performance.now() >= deadline) {
    throw new DOMException("This operation was aborted", "AbortError");
  }
}

function blockedFetch() {
  const error = new Error("Defuddle network fetch is disabled");
  error.code = "defuddle_fetch_blocked";
  return Promise.reject(error);
}

const nativeConsoleError = console.error.bind(console);
let defuddleQuietDepth = 0;
console.error = (...args) => {
  const head = args[0];
  if (defuddleQuietDepth > 0 && typeof head === "string" && head.startsWith("Defuddle")) return;
  nativeConsoleError(...args);
};

function quietDefuddle(fn) {
  defuddleQuietDepth += 1;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      defuddleQuietDepth -= 1;
    });
}

function turndownService() {
  const service = new TurndownService({ codeBlockStyle: "fenced", headingStyle: "atx" });
  service.use(gfm);
  return service;
}

function clip(markdown, maxChars) {
  const full = String(markdown || "");
  const limit = maxChars ?? READ_MARKDOWN_MAX_CHARS;
  const truncated = full.length > limit;
  const sliced = truncated ? full.slice(0, limit) : full;
  return {
    markdown: sliced,
    truncated,
    wordCount: sliced.split(/\s+/).filter(Boolean).length,
    omitted: false,
  };
}

function wordsOf(markdown) {
  const normalized = String(markdown || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/&#x?[0-9a-f]+;/gi, " ")
    .replace(/&[a-z]+;/gi, " ");
  return normalized.toLowerCase().match(/[a-z0-9]+/g) || [];
}

// Defuddle can keep an early section and drop a later discussion. The last
// eight visible words are the check. Shorter pages stay on Defuddle.
export function dropsLegacyTail(legacyMarkdown, hybridMarkdown) {
  const legacy = wordsOf(legacyMarkdown);
  if (legacy.length < 8) return false;
  const tail = legacy.slice(-8).join(" ");
  return !wordsOf(hybridMarkdown).join(" ").includes(tail);
}

function spanDropped(legacyMarkdown, hybridMarkdown) {
  const legacyHas = /(?:rowspan|colspan)\s*=/i.test(legacyMarkdown);
  return legacyHas && !/(?:rowspan|colspan)\s*=/i.test(hybridMarkdown);
}

export function rewriteRawTables(markdown) {
  const source = String(markdown || "");
  if (!/<table\b/i.test(source)) return { markdown: source, changed: false };
  const service = turndownService();
  let out = "";
  let cursor = 0;
  let changed = false;
  const lower = source.toLowerCase();
  while (cursor < source.length) {
    const fence = source.indexOf("```", cursor);
    const table = lower.indexOf("<table", cursor);
    if (table === -1) {
      out += source.slice(cursor);
      break;
    }
    if (fence !== -1 && fence < table) {
      const close = source.indexOf("```", fence + 3);
      const end = close === -1 ? source.length : close + 3;
      out += source.slice(cursor, end);
      cursor = end;
      continue;
    }
    let depth = 0;
    let pos = table;
    let end = -1;
    while (pos < source.length) {
      const nextOpen = lower.indexOf("<table", pos);
      const nextClose = lower.indexOf("</table>", pos);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth += 1;
        pos = nextOpen + 6;
        continue;
      }
      depth -= 1;
      pos = nextClose + "</table>".length;
      if (depth === 0) {
        end = pos;
        break;
      }
    }
    out += source.slice(cursor, table);
    if (end === -1) {
      out += source.slice(table);
      break;
    }
    const fragment = source.slice(table, end);
    let converted = fragment;
    try {
      const next = service.turndown(fragment).trim();
      if (next) converted = next;
    } catch {
      converted = fragment;
    }
    if (converted !== fragment) changed = true;
    out += converted;
    cursor = end;
  }
  return { markdown: out, changed };
}

export function readabilityMarkdown(html, baseUrl) {
  const { document } = parseHTML(String(html ?? ""));
  let article = null;
  try {
    article = new Readability(document).parse();
  } catch {
    return "";
  }
  const content = article?.content || "";
  if (!String(content).trim()) return "";
  try {
    return turndownService().turndown(content);
  } catch {
    return "";
  }
}

async function runDefuddle(html, baseUrl, defuddleImpl) {
  const { document } = parseHTML(String(html ?? ""));
  if (!document.documentElement) return { content: "" };
  const options = { markdown: true, useAsync: false, fetch: blockedFetch };
  const impl = defuddleImpl || ((doc, url, opts) => Defuddle(doc, url, opts));
  return quietDefuddle(() => impl(document, baseUrl, options));
}

function finish(markdown, maxChars, engine, reason) {
  return { ...clip(markdown, maxChars), engine, reason };
}

export async function hybridMarkdown(html, options = {}) {
  const maxChars = options.maxChars ?? READ_MARKDOWN_MAX_CHARS;
  const baseUrl = options.baseUrl || "https://example.invalid/";
  const htmlBytes = options.htmlBytes ?? Buffer.byteLength(String(html ?? ""));
  assertDeadline(options.deadline);
  let defuddleMarkdown = "";
  let failed = false;
  try {
    const result = await runDefuddle(html, baseUrl, options.defuddleImpl);
    defuddleMarkdown = String(result?.content || "");
  } catch {
    failed = true;
    defuddleMarkdown = "";
  }
  assertDeadline(options.deadline);
  const shortOnHuge = !failed && defuddleMarkdown.length < HYBRID_SHORT_UTF16 && htmlBytes > HYBRID_HUGE_HTML_BYTES;
  const needsFallback = failed || shortOnHuge || !defuddleMarkdown.trim();
  if (needsFallback) {
    if (options.readability === false && !shortOnHuge) {
      return finish("", maxChars, "none", failed ? "throw" : "empty");
    }
    const read = options.readabilityImpl
      ? String(await options.readabilityImpl(html, baseUrl) || "")
      : readabilityMarkdown(html, baseUrl);
    assertDeadline(options.deadline);
    if (read.trim()) {
      const reason = shortOnHuge ? "short-on-huge" : (failed ? "throw" : "empty");
      return finish(read, maxChars, "readability", reason);
    }
    if (shortOnHuge) return finish("", maxChars, "none", "short-on-huge");
    if (defuddleMarkdown.trim()) {
      const rewritten = rewriteRawTables(defuddleMarkdown);
      return finish(rewritten.markdown, maxChars, "defuddle", rewritten.changed ? "raw-table" : "primary");
    }
    return finish("", maxChars, "none", failed ? "throw" : "empty");
  }
  const rewritten = rewriteRawTables(defuddleMarkdown);
  return finish(rewritten.markdown, maxChars, "defuddle", rewritten.changed ? "raw-table" : "primary");
}

function asLegacy(result, reason) {
  return {
    markdown: result?.markdown || "",
    omitted: Boolean(result?.omitted),
    wordCount: result?.wordCount,
    truncated: Boolean(result?.omitted),
    engine: "legacy",
    reason,
  };
}

export async function readCapturedHtml(html, options) {
  assertDeadline(options.deadline);
  const source = String(html ?? "");
  const htmlBytes = options.htmlBytes ?? Buffer.byteLength(source);
  const hasTable = /<\/?table[\s/>]/i.test(source);
  const legacy = () => options.legacyConvert(source);
  if (!/<[a-z!]/i.test(source)) return asLegacy(legacy(), "not-html");
  if (budgetTooTight(options.deadline)) return asLegacy(legacy(), "tight-budget");

  // A refused or oversized source table stays on the preserver. That pass is
  // bounded, so a huge comment pile cannot spend the deadline inside Defuddle.
  if (hasTable) {
    const preserved = legacy();
    if (preserved.omitted) return asLegacy(preserved, "table-contract");
    if (htmlBytes <= HYBRID_HUGE_HTML_BYTES) {
      const defuddleOnly = await hybridMarkdown(source, { ...options, readability: false });
      assertDeadline(options.deadline);
      if (defuddleOnly.engine === "defuddle" && defuddleOnly.markdown.trim()
        && !spanDropped(preserved.markdown, defuddleOnly.markdown)
        && !dropsLegacyTail(preserved.markdown, defuddleOnly.markdown)) {
        return { ...defuddleOnly, omitted: false };
      }
      return asLegacy(preserved, "table-contract");
    }
  }

  if (hugeParseTooTight(options.deadline, htmlBytes)) return asLegacy(legacy(), "tight-budget");

  const hybrid = await hybridMarkdown(source, options);
  assertDeadline(options.deadline);
  if (hybrid.reason === "short-on-huge" && hybrid.markdown.trim()) {
    return { ...hybrid, omitted: false };
  }
  if (!hybrid.markdown.trim()) return asLegacy(legacy(), "empty-floor");
  const preserved = legacy();
  if (preserved.omitted || spanDropped(preserved.markdown, hybrid.markdown)) {
    return asLegacy(preserved, "table-contract");
  }
  if (dropsLegacyTail(preserved.markdown, hybrid.markdown)) {
    if (hybrid.engine === "defuddle") {
      const reread = options.readabilityImpl
        ? String(await options.readabilityImpl(source, options.baseUrl) || "")
        : readabilityMarkdown(source, options.baseUrl);
      const rewritten = rewriteRawTables(reread).markdown;
      const clipped = clip(rewritten, options.maxChars);
      if (clipped.markdown.trim() && !dropsLegacyTail(preserved.markdown, clipped.markdown)) {
        return { ...clipped, engine: "readability", reason: "tail-gap" };
      }
    }
    return asLegacy(preserved, "tail-gap");
  }
  return { ...hybrid, omitted: false };
}

export function readerPlainText(markdown) {
  return String(markdown || "")
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```/g, " "))
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}
