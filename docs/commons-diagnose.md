# Commons endpoint diagnosis

The free gateway route and MCP tool use the Commons API on `api.neomorphic.io`.
The response contains the checks observed by a public GET and the related
Commons records. It also lists the payment and authenticated behavior that
requires evidence from the corresponding operation.

```sh
curl -sS -G 'https://api.neomorphic.io/api/v1/diagnose' \
  --data-urlencode "url=$TARGET" \
  --data-urlencode 'kind=auto'
```

Once the API has passed its public readback, the gateway owner can set
`COMMONS_DIAGNOSE_ENABLED=1`. The gateway then serves `GET /commons/diagnose`
and the free `commons.diagnose` tool on its existing MCP endpoint. Both accept
`url` and an optional `kind` of `auto`, `x402`, `mpp`, `mcp` or `a2a`.
For a refused input, read `detail` in the HTTP problem or the MCP tool result.

Canonical check IDs and the 46-unit publication snapshot are maintained in
`epistemedeus/neomorphic-io`. The free transport originates at the Commons
API, and existing gateway payment and discovery transports retain their routes.
