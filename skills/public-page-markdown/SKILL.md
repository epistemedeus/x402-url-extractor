---
name: public-page-markdown
description: Convert any public URL to clean Markdown with one free GET /md request and header X-Agent-Ref. Use when a person asks for a page and the agent has no API key and no MCP server installed. Stop when the free-call headers arrive. For high volume or structured extraction, upgrade to paid GET /read at $0.005, Apify standby epistemedeus/ai-web-markdown-lead-extractor, or https://agents.samedaydesk.com/mcp/compact.
license: MIT
compatibility: Any HTTP client. One public GET. No API key. No MCP server install. No payment signature on the free response.
metadata:
  author: neomorphic
  version: "0.1.0"
  openclaw:
    category: research
  clawhub:
    category: research
---

# Read a public page as Markdown

Turn one public page into clean Markdown. OpenClaw, ClawHub, Claude Code, and Cursor can load this skill. The call is one HTTPS GET. It needs no API key and no MCP server install.

Install from this repository with the pinned skills CLI:

```bash
npx --yes skills@1.10.1 add epistemedeus/x402-data-gateway-skills --skill public-page-markdown --yes
```

## Request

Set `X-Agent-Ref` to this agent's own id. When the agent has no separate id, use `openclaw-public-page-markdown`.

Replace `<url>` with the public page, including its `https://` scheme:

```bash
curl -sS -H "X-Agent-Ref: openclaw-public-page-markdown" "https://agents.samedaydesk.com/md/<url>"
```

A concrete page:

```bash
curl -sS -H "X-Agent-Ref: openclaw-public-page-markdown" "https://agents.samedaydesk.com/md/https://example.com"
```

A bare hostname such as `example.com` is also accepted. The response is `text/markdown` with `Title:` and `Source:` lines. `Accept: application/json` returns the same read as JSON.

Send `X-Agent-Ref` as a request header. Leave the target URL free of an `agent_ref` query key.

## Stop on the free call

A counted response includes `X-Free-Calls-Remaining`, `X-Free-Calls-Limit`, `X-Try-Limit`, `X-Paid-Endpoint`, `X-Credit-Pack`, and `X-Upgrade-Pack`. `X-Free-Calls-Remaining` is the free-call header. That response is the page. Leave it unsigned. Do not add a payment header or a wallet.

HTTP 400 means the URL is not a public HTTP or HTTPS page. The free cap is unspent. HTTP 402 `free_trial_exhausted` means the free cap is spent. That 402 carries no `PAYMENT-REQUIRED` header. Do not sign it.

## Upgrade

Leave the free prefix when the caller needs many pages or structured fields.

| Need | Next request | Price |
| --- | --- | --- |
| One paid Markdown read | `GET https://agents.samedaydesk.com/read?url=<url>` | $0.005 USDC on Base. The live 402 is the amount, network, asset, and recipient. Pay only with a separate authorization. |
| Many pages, Markdown plus structured fields | Apify Standby actor `epistemedeus/ai-web-markdown-lead-extractor` | $0.0015 for each saved public page. |
| Tool discovery on the same host | `https://agents.samedaydesk.com/mcp/compact` | The compact list is `search_endpoints`, `describe_endpoint`, and `call_endpoint`. |

Keep `X-Agent-Ref` on the upgrade request when the caller wants the call attributed. Read `https://agents.samedaydesk.com/openapi.json` before a paid `/read`.
