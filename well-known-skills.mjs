import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const WELL_KNOWN_SKILLS_BASE = "/.well-known/skills";
export const WELL_KNOWN_SKILLS_INDEX_PATH = `${WELL_KNOWN_SKILLS_BASE}/index.json`;
export const WELL_KNOWN_SKILL_FILE = "SKILL.md";
export const WELL_KNOWN_SKILLS_CACHE_CONTROL = "public, max-age=3600";
export const WELL_KNOWN_SKILL_MAX_BYTES = 1_048_576;
export const WELL_KNOWN_SKILL_NAMES = Object.freeze([
  "web-extract",
  "page-change",
  "explicit-record",
]);

const SKILL_NAME_PATTERN = /^(?!-)(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_DESCRIPTION_LENGTH = 1024;
const INDEX_CONTENT_TYPE = "application/json; charset=utf-8";
const SKILL_CONTENT_TYPE = "text/markdown; charset=utf-8";
const MERCHANT_ROOT = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SKILLS_ROOT = join(MERCHANT_ROOT, "plugins", "samedaydesk-x402", "skills");

function fail(message) {
  throw new Error(`well-known skills projection invalid: ${message}`);
}

function readRegularFile(path, label) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    fail(`${label} cannot be opened without following symlinks: ${path}: ${error.message}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) fail(`${label} must be a regular file: ${path}`);
    if (st.size > WELL_KNOWN_SKILL_MAX_BYTES) {
      fail(`${label} exceeds ${WELL_KNOWN_SKILL_MAX_BYTES} bytes: ${path}`);
    }
    const bytes = readFileSync(fd);
    if (bytes.length > WELL_KNOWN_SKILL_MAX_BYTES) {
      fail(`${label} exceeds ${WELL_KNOWN_SKILL_MAX_BYTES} bytes: ${path}`);
    }
    return bytes.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function assertRegularDirectory(path, label) {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    fail(`${label} is missing: ${path}: ${error.message}`);
  }
  if (st.isSymbolicLink()) fail(`${label} must not be a symlink: ${path}`);
  if (!st.isDirectory()) fail(`${label} must be a directory: ${path}`);
}

function parseSkillFrontmatter(markdown, expectedName) {
  if (!markdown.startsWith("---\n")) fail(`${expectedName} SKILL.md must start with YAML frontmatter`);
  const end = markdown.indexOf("\n---\n", 4);
  if (end < 0) fail(`${expectedName} SKILL.md frontmatter must close`);
  const fields = {};
  for (const line of markdown.slice(4, end).split("\n")) {
    const match = /^(name|description|license):\s*(.*)$/.exec(line);
    if (!match) fail(`${expectedName} unexpected frontmatter line: ${line}`);
    fields[match[1]] = match[2];
  }
  if (fields.name !== expectedName) {
    fail(`${expectedName} frontmatter name ${fields.name || "<missing>"} does not match directory`);
  }
  if (!SKILL_NAME_PATTERN.test(fields.name)) fail(`invalid skill name: ${fields.name}`);
  const description = String(fields.description || "");
  if (!description || description.length > MAX_DESCRIPTION_LENGTH) {
    fail(`${expectedName} description must be 1-${MAX_DESCRIPTION_LENGTH} characters`);
  }
  return { name: fields.name, description };
}

function loadPortableSkill(skillsRoot, name) {
  const skillDir = join(skillsRoot, name);
  const skillFile = join(skillDir, WELL_KNOWN_SKILL_FILE);
  assertRegularDirectory(skillsRoot, "skills root");
  assertRegularDirectory(skillDir, `${name} skill directory`);
  const markdown = readRegularFile(skillFile, `${name} ${WELL_KNOWN_SKILL_FILE}`);
  if (markdown.includes("\uFEFF")) fail(`${name} SKILL.md must not have a BOM`);
  const meta = parseSkillFrontmatter(markdown, name);
  return {
    name: meta.name,
    description: meta.description,
    files: [WELL_KNOWN_SKILL_FILE],
    markdown,
  };
}

export function loadWellKnownSkills(skillsRoot = DEFAULT_SKILLS_ROOT) {
  return WELL_KNOWN_SKILL_NAMES.map((name) => loadPortableSkill(skillsRoot, name));
}

function publicIndexSkill(skill) {
  if (!skill || typeof skill.name !== "string" || typeof skill.description !== "string" || !Array.isArray(skill.files)) {
    fail("extra index skill is incomplete");
  }
  for (const file of skill.files) {
    if (typeof file !== "string" || file.length === 0 || file.startsWith("/") || file.includes("\\") || file.includes("\0")) {
      fail("extra index skill file is not allowlisted");
    }
    if (file.split("/").some((part) => part === "" || part === "." || part === "..")) {
      fail("extra index skill file is not allowlisted");
    }
  }
  const entry = {
    name: skill.name,
    description: skill.description,
    files: [...skill.files],
  };
  if (skill.source && typeof skill.source === "object") entry.source = skill.source;
  return entry;
}

export function buildWellKnownSkillsIndex(skills = loadWellKnownSkills(), extraIndexSkills = [], trailingSkills = []) {
  const entries = [
    ...skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      files: [...skill.files],
    })),
    ...extraIndexSkills.map((skill) => publicIndexSkill(skill)),
    ...trailingSkills.map((skill) => publicIndexSkill(skill)),
  ];
  const names = entries.map((skill) => skill.name);
  if (new Set(names).size !== names.length) fail(`duplicate skill name: ${names.join(",")}`);
  return { skills: entries };
}

export function canonicalWellKnownSkillsOrigin(publicUrl) {
  const origin = new URL(publicUrl).origin;
  if (!origin.startsWith("https://")) fail("canonical origin must be HTTPS");
  return origin;
}

export function canonicalWellKnownSkillsIndexUrl(publicUrl) {
  return `${canonicalWellKnownSkillsOrigin(publicUrl)}${WELL_KNOWN_SKILLS_INDEX_PATH}`;
}

export function canonicalWellKnownSkillUrl(publicUrl, name, servedNames = WELL_KNOWN_SKILL_NAMES) {
  if (!servedNames.includes(name)) fail(`unknown skill: ${name}`);
  return `${canonicalWellKnownSkillsOrigin(publicUrl)}${WELL_KNOWN_SKILLS_BASE}/${name}/${WELL_KNOWN_SKILL_FILE}`;
}

export function isWellKnownSkillsPath(pathname) {
  const path = String(pathname || "").split("?", 1)[0];
  return path === WELL_KNOWN_SKILLS_BASE || path.startsWith(`${WELL_KNOWN_SKILLS_BASE}/`);
}

export function resolveWellKnownSkillsPath(pathname, servedNames = WELL_KNOWN_SKILL_NAMES) {
  const path = String(pathname || "").split("?", 1)[0] || "";
  if (path === WELL_KNOWN_SKILLS_BASE || path === `${WELL_KNOWN_SKILLS_BASE}/`) {
    return { kind: "redirect-index" };
  }
  if (path === WELL_KNOWN_SKILLS_INDEX_PATH) return { kind: "index" };
  for (const name of servedNames) {
    if (path === `${WELL_KNOWN_SKILLS_BASE}/${name}`) {
      return { kind: "redirect-skill", name };
    }
    if (path === `${WELL_KNOWN_SKILLS_BASE}/${name}/${WELL_KNOWN_SKILL_FILE}`) {
      return { kind: "skill-md", name };
    }
  }
  return { kind: "not-found" };
}

function skillsHeaders(contentType, canonicalUrl) {
  return {
    "Content-Type": contentType,
    "Cache-Control": WELL_KNOWN_SKILLS_CACHE_CONTROL,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Link: `<${canonicalUrl}>; rel="canonical"`,
  };
}

function send(res, { status, headers, body, method }) {
  res.status(status);
  for (const [name, value] of Object.entries(headers)) res.set(name, value);
  if (method === "HEAD" || body === null || body === undefined) {
    if (typeof body === "string") res.set("Content-Length", Buffer.byteLength(body));
    return res.end();
  }
  return res.send(body);
}

export function handleWellKnownSkillsRequest(req, res, {
  publicUrl,
  skills = loadWellKnownSkills(),
  extraIndexSkills = [],
  trailingSkills = [],
  renderSkillMarkdown = (skill) => skill.markdown,
} = {}) {
  const method = String(req.method || "GET").toUpperCase();
  const origin = canonicalWellKnownSkillsOrigin(publicUrl);
  const servedNames = [
    ...skills.map((skill) => skill.name),
    ...trailingSkills.map((skill) => skill.name),
  ];
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": WELL_KNOWN_SKILLS_CACHE_CONTROL,
  };

  const resolved = resolveWellKnownSkillsPath(req.path, servedNames);
  if (resolved.kind === "not-found") {
    const body = JSON.stringify({ error: "Not found" });
    return send(res, {
      status: 404,
      headers: { ...corsHeaders, "Content-Type": INDEX_CONTENT_TYPE },
      body,
      method,
    });
  }

  if (method === "OPTIONS") {
    return send(res, {
      status: 204,
      headers: { ...corsHeaders, "Content-Length": "0" },
      body: null,
      method,
    });
  }

  if (method !== "GET" && method !== "HEAD") {
    const body = JSON.stringify({ error: "Method not allowed" });
    return send(res, {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": INDEX_CONTENT_TYPE },
      body,
      method,
    });
  }

  if (resolved.kind === "redirect-index") {
    return res.status(302).set({
      Location: `${origin}${WELL_KNOWN_SKILLS_INDEX_PATH}`,
      "Cache-Control": WELL_KNOWN_SKILLS_CACHE_CONTROL,
    }).end();
  }
  if (resolved.kind === "redirect-skill") {
    return res.status(302).set({
      Location: canonicalWellKnownSkillUrl(publicUrl, resolved.name, servedNames),
      "Cache-Control": WELL_KNOWN_SKILLS_CACHE_CONTROL,
    }).end();
  }
  if (resolved.kind === "index") {
    const body = `${JSON.stringify(buildWellKnownSkillsIndex(skills, extraIndexSkills, trailingSkills), null, 2)}\n`;
    return send(res, {
      status: 200,
      headers: skillsHeaders(INDEX_CONTENT_TYPE, canonicalWellKnownSkillsIndexUrl(publicUrl)),
      body,
      method,
    });
  }
  if (resolved.kind === "skill-md") {
    const skill = [...skills, ...trailingSkills].find((entry) => entry.name === resolved.name);
    if (!skill) {
      const body = JSON.stringify({ error: "Not found" });
      return send(res, {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": INDEX_CONTENT_TYPE },
        body,
        method,
      });
    }
    return send(res, {
      status: 200,
      headers: skillsHeaders(SKILL_CONTENT_TYPE, canonicalWellKnownSkillUrl(publicUrl, resolved.name, servedNames)),
      body: renderSkillMarkdown(skill),
      method,
    });
  }

  fail(`unhandled resolved path kind: ${resolved.kind}`);
}

export function mountWellKnownSkills(app, {
  publicUrl,
  skillsRoot = DEFAULT_SKILLS_ROOT,
  extraIndexSkills = [],
  trailingSkills = [],
  renderSkillMarkdown,
} = {}) {
  const skills = loadWellKnownSkills(skillsRoot);
  const handler = (req, res, next) => {
    if (!isWellKnownSkillsPath(req.path)) return next();
    return handleWellKnownSkillsRequest(req, res, {
      publicUrl,
      skills,
      extraIndexSkills,
      trailingSkills,
      renderSkillMarkdown,
    });
  };
  app.use(handler);
  return {
    index: buildWellKnownSkillsIndex(skills, extraIndexSkills, trailingSkills),
    names: [
      ...skills.map((skill) => skill.name),
      ...extraIndexSkills.map((skill) => skill.name),
      ...trailingSkills.map((skill) => skill.name),
    ],
  };
}
