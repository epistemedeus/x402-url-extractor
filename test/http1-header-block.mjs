import assert from "node:assert/strict";
import { request, validateHeaderName, validateHeaderValue } from "node:http";
import { createConnection } from "node:net";

const endOfHead = Buffer.from("\r\n\r\n");

export function summarizeQuoteHeaders(block) {
  assert.ok(block.subarray(-4).equals(endOfHead), "Complete HTTP/1 header block required");
  // Latin-1 preserves each received octet. Decoding to UTF-8 first would lose
  // framing information and could change the length of a non-ASCII field.
  const [statusLine, ...fields] = block.subarray(0, -4).toString("latin1").split("\r\n");
  const status = Number(/^HTTP\/1\.[01] (\d{3})\b/.exec(statusLine)?.[1]);
  assert.ok(status);
  const payment = fields.filter(field => /^payment-required:/i.test(field));
  assert.equal(payment.length, 1, "An unsigned 402 must carry one PAYMENT-REQUIRED field");
  return {
    status,
    lineBytes: Buffer.byteLength(payment[0], "latin1") + 2,
    headerBlockBytes: block.length,
    value: payment[0].slice(payment[0].indexOf(":") + 1).trim(),
  };
}

export function receiveHeaderBlock(base, route, forwardedHost, headers = {}, { method = "GET", body = "" } = {}) {
  const url = new URL(route, base);
  assert.equal(url.origin, base);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.protocol, "http:");
  if (forwardedHost) assert.match(forwardedHost, /^[a-z0-9.-]+$/);
  assert.ok(method === "GET" || method === "HEAD" || method === "POST");
  if (method === "POST") headers = { ...headers, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) };
  const host = forwardedHost || url.host;
  const forwarded = forwardedHost ? "X-Forwarded-Proto: https\r\n" : "";
  const extra = Object.entries(headers).map(([name, value]) => {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    return `${name}: ${value}\r\n`;
  }).join("");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    let buffer = Buffer.alloc(0);
    socket.setTimeout(5000);
    socket.on("timeout", () => socket.destroy(new Error("No complete HTTP header block")));
    socket.on("error", reject);
    socket.on("end", () => reject(new Error("Incomplete HTTP header block")));
    socket.on("connect", () => socket.write(
      `${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${host}\r\n${forwarded}${extra}Accept-Encoding: identity\r\nConnection: close\r\n\r\n${body}`,
    ));
    socket.on("data", bytes => {
      buffer = Buffer.concat([buffer, bytes]);
      const end = buffer.indexOf(endOfHead);
      if (end >= 0 && end + 4 <= 32768) {
        resolve(buffer.subarray(0, end + 4));
        socket.destroy();
      } else if (buffer.length >= 32768) {
        socket.destroy(new Error("HTTP header block exceeds capture limit"));
      }
    });
  });
}

// A fixture can receive the body from the configured merchant origin. Node
// fetch owns the Host header, so use HTTP/1 directly for that case.
export function receiveHttp1Response(url, { method, headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, async (res) => {
      try {
        const bytes = Buffer.concat(await Array.fromAsync(res));
        resolve(new Response(bytes.length ? bytes : null, { status: res.statusCode, headers: res.headers }));
      } catch (error) {
        reject(error);
      }
    });
    req.setTimeout(5000, () => req.destroy(new Error("Gateway fixture request timed out")));
    req.on("error", reject).end(body);
  });
}
