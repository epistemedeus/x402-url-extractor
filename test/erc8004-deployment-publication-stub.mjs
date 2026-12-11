// Test-only stand-in. The signed service-deployment statement is bound to
// https://agents.samedaydesk.com, so a non-production PUBLIC_URL cannot pass
// loadServiceDeploymentPublication. This stub lets that process reach the
// registration route. It does not sign, verify, or publish a deployment.
export function loadServiceDeploymentPublication() {
  return {
    active: false,
    paths: {
      statement: "/.well-known/agent-payment-policy-service-deployment.json",
      publicKey: "/.well-known/agent-payment-policy-service-deployment.pem",
    },
    statementId: "unminted-origin-test",
    publicKeyFingerprint: "sha256:00",
    operationalWallet: "DSG8V4tkhPQH9tWibYKzWePHYEgfocJXMWBfDxGDtaED",
    expiresAt: "2099-01-01T00:00:00.000Z",
    expiresInMs: 1,
    routeCount: 0,
    settlementCount: 0,
    envelope: { schemaVersion: "test" },
    publicKeyPem: "test",
  };
}
