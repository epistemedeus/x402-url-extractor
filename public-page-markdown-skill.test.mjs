import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { acquisitionIndexSkill } from "./machine-acquisition.mjs";
import {
  PUBLIC_PAGE_MARKDOWN_SHA256,
  loadPublicPageMarkdownSkill,
} from "./public-page-markdown-skill.mjs";
import {
  WELL_KNOWN_SKILL_NAMES,
  buildWellKnownSkillsIndex,
  handleWellKnownSkillsRequest,
  loadWellKnownSkills,
} from "./well-known-skills.mjs";

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_URL = "https://agents.samedaydesk.com";
const EM = "\u2014";

function createResponse() {
  const headers = {};
  let status = 200;
  let body = "";
  return {
    statusCode() { return status; },
    headers() { return headers; },
    body() { return body; },
    status(code) { status = code; return this; },
    set(name, value) {
      if (name && typeof name === "object") {
        for (const [key, val] of Object.entries(name)) headers[key.toLowerCase()] = String(val);
        return this;
      }
      headers[String(name).toLowerCase()] = String(value);
      return this;
    },
    end(chunk) { if (chunk !== undefined) body = String(chunk); return this; },
    send(chunk) { body = chunk; return this; },
  };
}

test("public-page-markdown pins the published SKILL.md bytes", () => {
  const skill = loadPublicPageMarkdownSkill();
  const bytes = readFileSync(join(REPO_ROOT, "skills", "public-page-markdown", "SKILL.md"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), PUBLIC_PAGE_MARKDOWN_SHA256);
  assert.equal(skill.sha256, PUBLIC_PAGE_MARKDOWN_SHA256);
  assert.equal(skill.name, "public-page-markdown");
  assert.deepEqual(skill.files, ["SKILL.md"]);
  assert.equal(bytes.toString("utf8").includes(EM), false);
  assert.equal(skill.markdown.includes('curl -sS -H "X-Agent-Ref: openclaw-public-page-markdown" "https://agents.samedaydesk.com/md/<url>"'), true);
  assert.match(skill.markdown, /X-Free-Calls-Remaining/);
  assert.match(skill.markdown, /\/md\//);
  assert.match(skill.description, /GET \/md/);
  assert.match(skill.description, /epistemedeus\/ai-web-markdown-lead-extractor/);
  assert.match(skill.description, /https:\/\/agents\.samedaydesk\.com\/mcp\/compact/);
  const pins = readFileSync(join(REPO_ROOT, "skills", "public-page-markdown", "pins.json"), "utf8");
  assert.equal(pins.includes(EM), false);
  assert.equal(JSON.parse(pins).files["SKILL.md"], PUBLIC_PAGE_MARKDOWN_SHA256);
});

test("public-page-markdown is the fifth well-known skill and its route serves the pinned bytes", () => {
  const skill = loadPublicPageMarkdownSkill();
  const index = buildWellKnownSkillsIndex(loadWellKnownSkills(), [acquisitionIndexSkill()], [skill]);
  assert.deepEqual(index.skills.map((entry) => entry.name), [
    ...WELL_KNOWN_SKILL_NAMES,
    "route-lock-receipt",
    "public-page-markdown",
  ]);
  assert.equal(index.skills.length, 5);
  const added = index.skills[4];
  assert.equal(added.description, skill.description);
  assert.deepEqual(added.files, ["SKILL.md"]);
  assert.equal(Object.keys(added).sort().join(","), "description,files,name");
  assert.equal(JSON.stringify(index).includes(EM), false);

  const served = createResponse();
  handleWellKnownSkillsRequest(
    { method: "GET", path: "/.well-known/skills/public-page-markdown/SKILL.md" },
    served,
    { publicUrl: PUBLIC_URL, trailingSkills: [skill] },
  );
  assert.equal(served.statusCode(), 200);
  assert.equal(served.headers()["content-type"], "text/markdown; charset=utf-8");
  assert.equal(served.body(), skill.markdown);
  assert.equal(createHash("sha256").update(served.body()).digest("hex"), PUBLIC_PAGE_MARKDOWN_SHA256);
  assert.equal(
    served.headers().link,
    `<${PUBLIC_URL}/.well-known/skills/public-page-markdown/SKILL.md>; rel="canonical"`,
  );

  const redirect = createResponse();
  handleWellKnownSkillsRequest(
    { method: "GET", path: "/.well-known/skills/public-page-markdown" },
    redirect,
    { publicUrl: PUBLIC_URL, trailingSkills: [skill] },
  );
  assert.equal(redirect.statusCode(), 302);
  assert.equal(redirect.headers().location, `${PUBLIC_URL}/.well-known/skills/public-page-markdown/SKILL.md`);

  const listed = createResponse();
  handleWellKnownSkillsRequest(
    { method: "GET", path: "/.well-known/skills/index.json" },
    listed,
    { publicUrl: PUBLIC_URL, extraIndexSkills: [acquisitionIndexSkill()], trailingSkills: [skill] },
  );
  const parsed = JSON.parse(listed.body());
  assert.equal(parsed.skills[4].name, "public-page-markdown");
  assert.equal(parsed.skills.length, 5);
});
