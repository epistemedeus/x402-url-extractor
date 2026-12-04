import { BlockList, isIP } from "node:net";
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { attributionHeader } from "./caller-attribution.mjs";

// Consume the existing journey ingress and crawler-range capture contracts
// from SameDayDesk traffic-context.mjs. This adapter never fetches ranges.
const ROLE_SOURCES = Object.freeze({
  "OAI-SearchBot": ["https://openai.com/searchbot.json", "openai", "search"],
  "ChatGPT-User": ["https://openai.com/chatgpt-user.json", "openai", "user"],
  "GPTBot": ["https://openai.com/gptbot.json", "openai", "training"],
  Anthropic: ["https://claude.com/crawling/bots.json", "anthropic", null],
  PerplexityBot: ["https://www.perplexity.ai/perplexitybot.json", "perplexity", "search"],
  "Perplexity-User": ["https://www.perplexity.ai/perplexity-user.json", "perplexity", "user"],
  Googlebot: ["https://developers.google.com/static/crawling/ipranges/common-crawlers.json", "google", "common_crawler"],
  bingbot: ["https://www.bing.com/toolbox/bingbot.json", "microsoft", "search"],
  GoogleUserTriggeredAgent: ["https://developers.google.com/static/crawling/ipranges/user-triggered-agents.json", "google", "user_agent"],
});
const DECLARED_SOURCES = new Map([
  ["OAI-SearchBot", "OAI-SearchBot"], ["ChatGPT-User", "ChatGPT-User"], ["GPTBot", "GPTBot"],
  ["Claude-User", "Anthropic"], ["ClaudeBot", "Anthropic"], ["Claude-SearchBot", "Anthropic"],
  ["PerplexityBot", "PerplexityBot"], ["Perplexity-User", "Perplexity-User"], ["Googlebot", "Googlebot"],
]);
const MAX_AGE = 7 * 86400000;
const MAX_PREFIXES = 4096;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d\d\d)?Z$/;

export const NO_INGRESS_OBSERVATION = Object.freeze({
  ingressProof: "unknown",
  rangeProvider: null,
  rangeRole: null,
  rangeProof: "unknown",
  rangeSource: null,
  rangeReceivedAt: null,
  declaredRoleRelation: "unknown",
});

function address(value) {
  if (typeof value !== "string" || value.includes("%")) return null;
  const ip = value.slice(0, 7).toLowerCase() === "::ffff:" && isIP(value.slice(7)) === 4 ? value.slice(7) : value;
  const family = isIP(ip);
  return family ? { ip, type: family === 4 ? "ipv4" : "ipv6" } : null;
}

function compileRanges(cidrs) {
  if (!Array.isArray(cidrs) || !cidrs.length || cidrs.length > MAX_PREFIXES) return null;
  const block = new BlockList();
  for (const cidr of cidrs) {
    if (typeof cidr !== "string" || cidr.length > 64) return null;
    const [base, bits, extra] = cidr.split("/");
    const parsed = address(base);
    if (extra !== undefined || !parsed || parsed.ip !== base || !/^[1-9]\d{0,2}$/.test(bits)
      || Number(bits) > (parsed.type === "ipv4" ? 32 : 128)) return null;
    block.addSubnet(base, Number(bits), parsed.type);
  }
  return block;
}

function receivedAt(value) {
  if (typeof value !== "string" || !ISO_TIME.test(value)) return null;
  const time = Date.parse(value);
  const normalized = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
  return Number.isFinite(time) && new Date(time).toISOString() === normalized
    ? time : null;
}

export function installedAttributionIngress({
  policyJson = process.env.JOURNEY_INGRESS_POLICY,
  snapshot = new URL("./crawler-ranges.json", import.meta.url),
} = {}) {
  let policy, ranges, fd;
  try {
    if (typeof policyJson === "string" && policyJson.length <= 65536) policy = JSON.parse(policyJson);
  } catch { /* No enrolled policy. */ }
  try {
    fd = openSync(snapshot, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.nlink === 1 && (stat.uid === 0 || stat.uid === process.getuid())
      && !(stat.mode & 0o022) && stat.size > 0 && stat.size <= 1024 * 1024) {
      const bytes = Buffer.alloc(stat.size + 1);
      const count = readSync(fd, bytes, 0, bytes.length);
      const after = fstatSync(fd);
      if (count === stat.size && after.size === stat.size && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs) {
        ranges = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)));
      }
    }
  } catch { /* No complete captured snapshot. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return createAttributionIngress({ policy, ranges });
}

function prepareCut(ranges, now) {
  if (ranges?.schema !== "journey.crawler-ranges.v1" || !Array.isArray(ranges.providers)
    || !ranges.providers.length || ranges.providers.length > Object.keys(ROLE_SOURCES).length) return null;
  const time = receivedAt(ranges.readAt);
  if (time === null || time > now || now - time > MAX_AGE) return null;
  const all = new Map();
  for (const entry of ranges.providers) {
    const source = Object.hasOwn(ROLE_SOURCES, entry?.name) ? ROLE_SOURCES[entry.name] : null;
    if (!source || entry.url !== source[0] || all.has(entry.name)) return null;
    const block = compileRanges(entry.cidrs);
    if (!block) return null;
    all.set(entry.name, block);
  }
  return { time, all };
}

export function createAttributionIngress({ policy, ranges, now = Date.now() } = {}) {
  const policyValid = policy?.schema === "journey.ingress.v1" && policy.overwritesHeaders === true
    && typeof policy.receipt === "string" && policy.receipt.length > 0 && policy.receipt.length <= 256
    && typeof policy.clientIpHeader === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(policy.clientIpHeader);
  const peers = policyValid ? compileRanges(policy.peerCidrs) : null;
  const clientHeader = peers ? policy.clientIpHeader : null;
  let cut = null;
  const updateRanges = (replacement, updateAt = Date.now()) => {
    try {
      const next = prepareCut(replacement, updateAt);
      if (!next || (cut && next.time <= cut.time)) return false;
      cut = next;
      return true;
    } catch { return false; }
  };
  if (ranges) updateRanges(ranges, now);
  return Object.freeze({
    updateRanges,
    observe(req, declaredToken, at = Date.now()) {
      try {
        const peer = address(req?.socket?.remoteAddress);
        if (!peer) return NO_INGRESS_OBSERVATION;
        const enrolled = peers?.check(peer.ip, peer.type);
        const client = enrolled ? address(attributionHeader(req, clientHeader, 64)) : null;
        // A match for a direct transport peer describes that peer only.
        // If a trusted proxy's overwritten header is missing, do not compare the proxy itself.
        const ip = enrolled ? client : peer;
        const proof = enrolled ? (client ? "enrolled_proxy" : "unknown") : "transport_peer";
        const base = { ...NO_INGRESS_OBSERVATION, ingressProof: proof };
        if (!ip || !cut || at < cut.time || at - cut.time > MAX_AGE) return base;
        const matches = [...cut.all].filter(([, block]) => block.check(ip.ip, ip.type));
        if (!matches.length) return base;
        const providers = new Set(matches.map(([name]) => ROLE_SOURCES[name][1]));
        if (providers.size !== 1) return base;
        const [source] = matches[0];
        const [, provider, role] = ROLE_SOURCES[source];
        const declaredSource = DECLARED_SOURCES.get(declaredToken);
        const mismatch = declaredSource && !matches.some(([name]) => name === declaredSource);
        return {
          ...base,
          rangeProvider: provider,
          rangeRole: matches.length === 1 ? role : null,
          rangeProof: matches.length === 1 && role ? "role_range" : "organization_range",
          rangeSource: matches.length === 1 ? source : null,
          rangeReceivedAt: new Date(cut.time).toISOString(),
          declaredRoleRelation: mismatch ? "mismatch" : declaredSource && matches.length === 1 && role ? "matched" : "unknown",
        };
      } catch {
        return NO_INGRESS_OBSERVATION;
      }
    },
  });
}

export function safeIngressObservation(value) {
  if (!value || value.ingressProof == null) return Object.fromEntries(Object.keys(NO_INGRESS_OBSERVATION).map(key => [key, null]));
  const ingressProof = ["transport_peer", "enrolled_proxy"].includes(value.ingressProof) ? value.ingressProof : "unknown";
  const base = { ...NO_INGRESS_OBSERVATION, ingressProof };
  if (ingressProof === "unknown" || receivedAt(value.rangeReceivedAt) === null) return base;
  const source = Object.hasOwn(ROLE_SOURCES, value.rangeSource) ? value.rangeSource : null;
  if (source) {
    const [, provider, role] = ROLE_SOURCES[source];
    const proof = role ? "role_range" : "organization_range";
    if (value.rangeProvider !== provider || value.rangeRole !== role || value.rangeProof !== proof) return base;
    return { ...base, rangeSource: source, rangeProvider: provider, rangeRole: role, rangeProof: proof,
      rangeReceivedAt: value.rangeReceivedAt, declaredRoleRelation: value.declaredRoleRelation === "mismatch" ? "mismatch"
        : role && value.declaredRoleRelation === "matched" ? "matched" : "unknown" };
  }
  if (value.rangeSource !== null || value.rangeRole !== null || value.rangeProof !== "organization_range"
    || !Object.values(ROLE_SOURCES).some(([, provider]) => provider === value.rangeProvider)) return base;
  return { ...base, rangeProvider: value.rangeProvider, rangeProof: "organization_range",
    rangeReceivedAt: value.rangeReceivedAt, declaredRoleRelation: value.declaredRoleRelation === "mismatch" ? "mismatch" : "unknown" };
}
