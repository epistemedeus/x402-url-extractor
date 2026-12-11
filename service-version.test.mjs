import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { SERVICE_VERSION } from "./service-version.mjs";

test("uses package.json as the single service version source", () => {
  const packageJson = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  const packageLock = JSON.parse(readFileSync(new URL("./package-lock.json", import.meta.url), "utf8"));
  const registryDescriptor = JSON.parse(readFileSync(new URL("./server.json", import.meta.url), "utf8"));
  assert.equal(SERVICE_VERSION, packageJson.version);
  assert.equal(packageLock.version, SERVICE_VERSION);
  assert.equal(packageLock.packages[""].version, SERVICE_VERSION);
  assert.equal(registryDescriptor.version, SERVICE_VERSION);
  assert.ok(registryDescriptor.description.length <= 100);
  assert.match(registryDescriptor.description, /\/try\/read/);
  assert.equal(registryDescriptor.description.includes("\u2014"), false);
  assert.equal(registryDescriptor.repository.url, "https://github.com/epistemedeus/x402-url-extractor");
  assert.deepEqual(registryDescriptor.remotes, [{
    type: "streamable-http",
    url: "https://agents.samedaydesk.com/mcp",
  }]);
  const glama = JSON.parse(readFileSync(new URL("./glama.json", import.meta.url), "utf8"));
  assert.equal(glama.$schema, "https://glama.ai/mcp/schemas/server.json");
  assert.deepEqual(glama.maintainers, ["epistemedeus"]);
  const smithery = readFileSync(new URL("./smithery.yaml", import.meta.url), "utf8");
  assert.match(smithery, /^name: x402-data-gateway$/m);
  assert.match(smithery, /^target: remote$/m);
  assert.match(smithery, /type: streamableHttp/);
  assert.match(smithery, /url: https:\/\/agents\.samedaydesk\.com\/mcp/);
  assert.equal(`${registryDescriptor.description}${smithery}${JSON.stringify(glama)}`.includes("\u2014"), false);
  assert.match(SERVICE_VERSION, /^\d+\.\d+\.\d+$/);
});
