import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { WELL_KNOWN_SKILL_FILE, WELL_KNOWN_SKILL_MAX_BYTES } from "./well-known-skills.mjs";

export const PUBLIC_PAGE_MARKDOWN_NAME = "public-page-markdown";
export const PUBLIC_PAGE_MARKDOWN_SHA256 = "e1e0c6176760d50d94a07f0abf07fc8fdb530788f87787a255f4102a5f385fcd";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = join(MODULE_DIR, "skills", PUBLIC_PAGE_MARKDOWN_NAME);

function fail(message) {
  const error = new Error(`public-page-markdown skill invalid: ${message}`);
  error.code = "public_page_markdown_invalid";
  throw error;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readRegularFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    fail(`cannot open without following symlinks: ${path}: ${error.message}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) fail(`not a regular file: ${path}`);
    if (st.size > WELL_KNOWN_SKILL_MAX_BYTES) fail(`file exceeds ${WELL_KNOWN_SKILL_MAX_BYTES} bytes: ${path}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function assertRegularDirectory(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    fail(`skill directory is missing: ${path}: ${error.message}`);
  }
  if (st.isSymbolicLink()) fail(`skill directory must not be a symlink: ${path}`);
  if (!st.isDirectory()) fail(`skill directory must be a directory: ${path}`);
}

export function loadPublicPageMarkdownSkill(skillDir = DEFAULT_DIR) {
  assertRegularDirectory(skillDir);
  const pins = JSON.parse(readRegularFile(join(skillDir, "pins.json")).toString("utf8"));
  if (pins.skill !== PUBLIC_PAGE_MARKDOWN_NAME) fail(`pin skill ${pins.skill} is not ${PUBLIC_PAGE_MARKDOWN_NAME}`);
  if (pins.license !== "MIT") fail("pin license is not MIT");
  const pinned = pins.files?.[WELL_KNOWN_SKILL_FILE];
  if (pinned !== PUBLIC_PAGE_MARKDOWN_SHA256) fail("pin digest does not match the published skill bytes");
  const bytes = readRegularFile(join(skillDir, WELL_KNOWN_SKILL_FILE));
  const digest = sha256(bytes);
  if (digest !== pinned) fail(`changed content: ${WELL_KNOWN_SKILL_FILE}`);
  const markdown = bytes.toString("utf8");
  if (markdown.includes("\uFEFF")) fail("SKILL.md must not have a BOM");
  if (markdown.includes("\u2014")) fail("SKILL.md must not contain an em dash");
  const front = /^---\n([\s\S]+?)\n---\n/.exec(markdown);
  if (!front) fail("SKILL.md is missing frontmatter");
  const name = /^name: (.+)$/m.exec(front[1])?.[1];
  const description = /^description: (.+)$/m.exec(front[1])?.[1];
  if (name !== PUBLIC_PAGE_MARKDOWN_NAME) fail(`frontmatter name ${name || "<missing>"} does not match the pin`);
  if (!description || description.length > 1024) fail("description must be 1-1024 characters");
  if (!markdown.includes('curl -sS -H "X-Agent-Ref: openclaw-public-page-markdown" "https://agents.samedaydesk.com/md/<url>"')) {
    fail("SKILL.md is missing the free /md curl");
  }
  return {
    name,
    description,
    files: [WELL_KNOWN_SKILL_FILE],
    markdown,
    sha256: digest,
  };
}
