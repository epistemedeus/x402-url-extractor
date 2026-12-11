// Live UTF-8 size of the tools/list JSON each MCP route returns.
// tokens are Math.ceil(bytes / 4). No tokenizer.

export const MCP_BUDGET_ACCEPT = "application/json, text/event-stream";
export const MCP_BUDGET_PROTOCOL = "2025-11-25";
export const MCP_BUDGET_ENDPOINTS = Object.freeze({
  compact_mcp: "https://agents.samedaydesk.com/mcp/compact",
  full_mcp: "https://agents.samedaydesk.com/mcp",
  budget_url: "https://agents.samedaydesk.com/mcp/budget.json",
});

const CLIENT = Object.freeze({ name: "mcp-budget", version: "1" });

export function initializeMessage() {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: MCP_BUDGET_PROTOCOL,
      capabilities: {},
      clientInfo: { ...CLIENT },
    },
  };
}

export function toolsListMessage() {
  return {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  };
}

export function utf8Bytes(text) {
  return Buffer.byteLength(String(text), "utf8");
}

export function estimateTokens(bytes) {
  if (!Number.isInteger(bytes) || bytes < 0) throw new Error("mcp_budget_bytes");
  return Math.ceil(bytes / 4);
}

// percent is the share of full tools/list bytes removed, rounded half up to 2 decimals.
export function percentReduction(savedBytes, fullBytes) {
  if (!Number.isInteger(savedBytes) || !Number.isInteger(fullBytes) || fullBytes <= 0) return 0;
  return Math.round((savedBytes / fullBytes) * 10000) / 100;
}

export function jsonRpcJsonText(body, contentType) {
  const type = String(contentType || "").toLowerCase();
  const text = String(body ?? "");
  if (type.includes("application/json") && !type.includes("text/event-stream")) return text;
  if (type.includes("text/event-stream") || text.startsWith("event:") || text.startsWith("data: ")) {
    const lines = text.split(/\r?\n/).filter((line) => line.startsWith("data: "));
    if (!lines.length) throw new Error("mcp_json_missing");
    return lines.at(-1).slice(6);
  }
  return text;
}

export function assembleMcpBudget(compact, full) {
  const compactBytes = utf8Bytes(compact.json);
  const fullBytes = utf8Bytes(full.json);
  const compactTokens = estimateTokens(compactBytes);
  const fullTokens = estimateTokens(fullBytes);
  const names = compact.tools.map((tool) => tool.name);
  return {
    compact: {
      tool_count: compact.tools.length,
      tool_names: names,
      bytes: compactBytes,
      tokens: compactTokens,
    },
    full: {
      tool_count: full.tools.length,
      bytes: fullBytes,
      tokens: fullTokens,
    },
    savings: {
      bytes: fullBytes - compactBytes,
      tokens: fullTokens - compactTokens,
      percent: percentReduction(fullBytes - compactBytes, fullBytes),
    },
    endpoints: {
      compact_mcp: MCP_BUDGET_ENDPOINTS.compact_mcp,
      full_mcp: MCP_BUDGET_ENDPOINTS.full_mcp,
      budget_url: MCP_BUDGET_ENDPOINTS.budget_url,
    },
  };
}

async function postRpc(url, message, extraHeaders = {}) {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      accept: MCP_BUDGET_ACCEPT,
      "content-type": "application/json",
      "x-samedaydesk-referral-hop": "1",
      ...extraHeaders,
    },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.text();
  if (response.status !== 200) throw new Error(`mcp_http_${response.status}`);
  const json = jsonRpcJsonText(raw, response.headers.get("content-type"));
  let payload;
  try {
    payload = JSON.parse(json);
  } catch {
    throw new Error("mcp_json_invalid");
  }
  if (payload?.error) throw new Error("mcp_rpc_error");
  return { json, payload };
}

export async function readToolsList(origin, path) {
  const endpoint = `${String(origin).replace(/\/$/, "")}${path}`;
  const initialized = await postRpc(endpoint, initializeMessage());
  const version = initialized.payload?.result?.protocolVersion;
  if (typeof version !== "string" || version.length === 0) throw new Error("mcp_initialize_failed");
  const listed = await postRpc(endpoint, toolsListMessage(), { "mcp-protocol-version": version });
  const tools = listed.payload?.result?.tools;
  if (!Array.isArray(tools)) throw new Error("mcp_tools_list_failed");
  if (listed.payload?.result?.nextCursor != null) throw new Error("mcp_tools_list_paged");
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || tool.name.length === 0) throw new Error("mcp_tools_list_failed");
  }
  return { tools, json: listed.json };
}

export async function liveMcpBudget(origin) {
  const compact = await readToolsList(origin, "/mcp/compact");
  const full = await readToolsList(origin, "/mcp");
  return assembleMcpBudget(compact, full);
}

export async function sendMcpBudget(req, res) {
  res.set("Cache-Control", "no-store");
  const port = req.socket?.localPort;
  if (!Number.isInteger(port) || port <= 0) {
    res.status(503).json({ error: "mcp_budget_unavailable", charged: false });
    return;
  }
  try {
    const snapshot = await liveMcpBudget(`http://127.0.0.1:${port}`);
    res.status(200).json(snapshot);
  } catch {
    if (!res.headersSent) res.status(503).json({ error: "mcp_budget_unavailable", charged: false });
  }
}
