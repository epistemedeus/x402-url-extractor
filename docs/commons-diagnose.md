# Commons endpoint diagnosis

`commons.diagnose` reports what an anonymous GET observes at one public HTTPS URL. The engine uses the merchant's payment-preflight transport for the target headers and the existing discoverability reader for `/openapi.json` and `/.well-known/agent-card.json` on the same origin. It reads those two public documents as data and discards the exact-target response body during the headers read. It follows no redirects or links and sends no auth, cookies or payment headers. The existing URL normalizer sorts query keys.

`ok` describes whether the input yielded a diagnosis. Use `observations`, `findings`, `detail` and `help` to interpret the result, including a 402, 404 or transport failure. `checkedAt` is the observation time and may be up to 30 seconds old. Transport failures and target 5xx responses are eligible for immediate retry. The cache holds up to 128 recent probe entries per service process. It keeps no record lookup results.

`recordMatches` lists the failure families surfaced by findings. The owner supplies `lookupPublishedRecords(family)` from its curated publication view. The function returns the current matching `{ unit, recordURL }` entries. `unit` is the original native cq v1 knowledge unit, including its namespaced `extensions` when present. `recordURL` is the exact HTTPS public permalink supplied by the owner or `null`. An empty, unpublished or unavailable match remains unresolved. The owner's publication view determines which revisions to admit. The diagnostic leaves `sellerClaim` unresolved pending owner publication. [Mozilla cq v1 knowledge-unit schema](https://github.com/mozilla-ai/cq/blob/be6aaeb0f7f0a6f46ead808b18d2fbd7b8aa4214/schema/knowledge_unit.json)

## Observed rules and primary sources

| Rule | Output and interpretation | Pinned source |
| --- | --- | --- |
| HTTP availability | Status on this GET. `404`, `410` and `5xx` are unavailable for this read. `401`, `403`, `405` and redirects are reported separately. Transport failure leaves HTTP status unknown. | [RFC 9110 §§9.3.1, 15](https://www.rfc-editor.org/rfc/rfc9110.html#section-15), [merchant transport at the base commit](https://github.com/epistemedeus/x402-url-extractor/blob/259004f677d868903736fa4a882bec98cf23d80d/payment-offer-preflight.mjs) |
| x402 header size | Bytes in the received `PAYMENT-REQUIRED` value. At 4,096 bytes or more the value alone consumes the Plan 33 response-header budget. Parser overflow leaves the challenge value size unknown. | [x402 HTTP v2](https://github.com/x402-foundation/x402/blob/60d769393d3814b1f588325dcd8d3422411de9ff/specs/transports-v2/http.md), [x402 issue #3803](https://github.com/x402-foundation/x402/issues/3803), [Node 22 HTTP parser](https://nodejs.org/download/release/v22.23.0/docs/api/http.html#httpmaxheadersize) |
| x402 declaration | Base64 JSON object, protocol version, maintained v2 SDK field shape, CAIP-2 network syntax, advertised atomic amounts, resource origin and path, and Bazaar extension presence. | [x402 core v2](https://github.com/x402-foundation/x402/blob/60d769393d3814b1f588325dcd8d3422411de9ff/specs/x402-specification-v2.md), [Bazaar extension](https://github.com/x402-foundation/x402/blob/60d769393d3814b1f588325dcd8d3422411de9ff/specs/extensions/bazaar.md), [CAIP-2 final](https://standards.chainagnostic.org/CAIPs/caip-2), [@x402/core 2.34.0](https://www.npmjs.com/package/@x402/core/v/2.34.0) |
| MPP declaration | Payment and Bearer scheme presence, shape of the first Payment challenge and any expiry at read time. Method-specific credential validation and later challenges are outside this check. | [Payment HTTP Authentication Scheme, draft-01 §4](https://datatracker.ietf.org/doc/html/draft-httpauth-payment-01), [mppx 0.8.15](https://www.npmjs.com/package/mppx/v/0.8.15) |
| Public OpenAPI | Version field, whether the literal target path declares GET or POST, and whether that GET declares an `application/json` 2xx schema. Templates, schema validation and `$ref` resolution are outside the check. | [OpenAPI 3.0.3](https://spec.openapis.org/oas/v3.0.3), [OpenAPI 3.1.0](https://spec.openapis.org/oas/v3.1.0) |
| Public Agent Card | Presence of a name and endpoint declaration, interface and skill counts when exposed, streaming declaration and signature count. Endpoint declarations and signatures are read as fields. | [A2A 1.0.0 Agent Card](https://a2a-protocol.org/v1.0.0/specification/), [A2A 0.3.0 Agent Card](https://a2a-protocol.org/v0.3.0/specification/) |

## Failure-family coverage

All published record mappings were unresolved at source handoff. The family number is a lookup key into the owner's curated corpus. Probe findings do not establish the unseen parts of these failure families.

| Family | Directly observed when present | Not observable with this probe | Published cq mapping |
| --- | --- | --- | --- |
| 1. x402 oversized challenge | Received `PAYMENT-REQUIRED` value size, or parser overflow without a size | Acceptance by a different client parser | Unresolved |
| 2. x402 overcharge and caller spending cap | Advertised atomic amount | The amount ultimately charged and whether the caller enforces a cap | Unresolved |
| 3. x402 duplicate settlement | | Settle-once behavior on concurrent or retried requests | Unresolved |
| 4. x402 settlement timeout | | On-chain completion after timeout and delivery of the corresponding response | Unresolved |
| 5. x402 facilitator extension response | | Extension fields on `/verify` and `/settle` | Unresolved |
| 6. x402 unavailable Bazaar listing | Anonymous GET status or transport failure for the supplied URL | Listing-population health and whether an origin verifies or settles | Unresolved |
| 7. x402 paid delivery and dispute evidence | | A receipt binding settlement to the delivered body | Unresolved |
| 8. x402 version and network drift | Declared version, network identifier syntax and offer shape | Installed SDKs, client chain choice and signed payload validity | Unresolved |
| 9. MPP spent recipient on retry | | Single-use recipient behavior after a paid failed verify | Unresolved |
| 10. MPP TAP derived-component signatures | | Signature validity for method, scheme or query in an actual signed request | Unresolved |
| 11. MPP x402 bridge drops extensions | Public Bazaar declaration, if present | Extension and metadata fidelity through bridge verification and settlement | Unresolved |
| 12. MPP auth and payment sequencing | Anonymous status and the advertised Payment or Bearer challenge | Credential sequencing and retry after payment or authentication | Unresolved |
| 13. MCP mutating replay | | External side effects after loss of the first POST response | Unresolved |
| 14. MCP OAuth refresh and scope errors | Anonymous status and Bearer challenge presence | Authenticated initialization, token refresh, audience and tool scope behavior | Unresolved |
| 15. MCP cancellation and SSE initialization | | POST cancellation, pre-init races and replica behavior | Unresolved |
| 16. MCP `tools/list` schema dialect | Public OpenAPI schema declaration, if present | JSON Schema dialect returned by MCP `tools/list` | Unresolved |
| 17. MCP stdio reconnect | | Local subprocess lifecycle and preservation of structured errors | Unresolved |
| 18. A2A card canonicalization | Basic public card fields and signature count | Canonical bytes, signature validity and signer identity | Unresolved |
| 19. A2A delegated authority and budgets | Public endpoint and capabilities declaration | Delegated authority, spend policy and receipt propagation | Unresolved |
| 20. A2A authenticated retry and streams | | POST retry, type coercion and runtime stream termination | Unresolved |

Use the `limitations[].nextCheck` instructions with the owner's maintained clients and sandbox. For MCP schema or retry issues, capture the negotiated protocol version and `tools/list` before exercising a mutating call with controlled response loss. For payment issues, compare request identity, the settlement receipts and the delivered response digest. For card signing, compare the canonical bytes before comparing signature results. [MCP 2025-11-25 lifecycle and authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic)

## Owner mount

Add the following to the existing HTTP owner entry point alongside the other free GET routes and before the payment gate. Reuse the instance in the existing `mcpTools` array. The snippets apply to `server.js`. Its current free MCP adapter supplies JSON in `content[0].text` and sets `isError` for the invalid input response.

```js
import { createCommonsDiagnose } from "./commons-diagnose.mjs";

const diagnose = createCommonsDiagnose();
app.get("/commons/diagnose", async (req, res, next) => {
  try {
    const report = await diagnose({ url: req.query.url });
    return report.ok
      ? res.json(report)
      : res.status(400).type("application/problem+json").json({ status: 400, ...report });
  } catch (error) {
    return next(error);
  }
});
```

```js
// Add to the existing mcpTools array.
{
  name: "commons.diagnose",
  free: true,
  method: "GET",
  route: "/commons/diagnose",
  price: "$0",
  description: "Read the public payment challenges and discovery declarations of one HTTPS endpoint. charged is false.",
  inputSchema: { url: z.string() },
  annotations: { readOnlyHint: true, openWorldHint: true },
  run: ({ url }) => diagnose({ url }),
},
```

Register `commons.diagnose` in the existing MCP selection metadata and free-tool descriptor. Include it in the owner's route-binding inspection as a free tool. After mounting, an ordinary client should receive the report body and a maintained MCP client should discover and call `commons.diagnose` without payment. Use the same bad URL in both paths to check that `help.nextCheck` reaches the HTTP problem body and MCP `isError` text. For existing paid routes that acquire a related record, append the one-line fix and published URL to `detail`, include `help` in the body and leave protocol fields in place. The paid MCP error and CLI should carry that actionable detail in `content[0].text` and stderr. `Link: rel="help"` is supplementary. [RFC 9457 §§3.1.4, 3.2](https://www.rfc-editor.org/rfc/rfc9457.html#section-3.1.4)

```sh
curl -sS -G "$BASE/commons/diagnose" --data-urlencode "url=$TARGET" > diagnose.json
jq -r '.detail' diagnose.json >&2
jq '{observations, findings, recordMatches, limitations}' diagnose.json
```

To reproduce a large x402 declaration from the seller side, save the unpaid GET headers, count the complete header block, and move verbose discovery examples to the OpenAPI document or response body. Then repeat from the intended maintained client.

```sh
curl -sS --http1.1 -D headers.txt -o /dev/null "$TARGET"
wc -c < headers.txt
awk 'tolower($1) == "payment-required:" { print $2 }' headers.txt | tr -d '\r' | base64 -d | jq '{x402Version, networks: [.accepts[]?.network]}'
```
