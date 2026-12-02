import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import test from "node:test";
import { promisify } from "node:util";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { receiveHeaderBlock, summarizeQuoteHeaders } from "./http1-header-block.mjs";

const quote = encodePaymentRequiredHeader({ x402Version: 2, error: "Café", accepts: [] });
const status = "HTTP/1.1 402 Payment Required\r\n";
const payment = `Payment-Required: ${quote}\r\n`;
const fields = "X-Fixture: café\r\nX-Fixture: 東京\r\nContent-Length: 0\r\nConnection: close\r\n";
const reply = Buffer.from(status + fields + payment + "\r\n");

test("header byte limits include every duplicate field, UTF-8 octet, CRLF and final empty line", () => {
  const read = summarizeQuoteHeaders(reply);
  assert.equal(read.headerBlockBytes, Buffer.byteLength(status + fields + payment + "\r\n"));
  assert.ok(read.headerBlockBytes > (status + fields + payment + "\r\n").length);
  assert.equal(read.lineBytes, Buffer.byteLength(payment));
  assert.equal(decodePaymentRequiredHeader(read.value).error, "Café");
  const ambiguous = Buffer.from(status + fields + payment + payment.replace("Payment-Required", "payment-required") + "\r\n");
  assert.throws(() => summarizeQuoteHeaders(ambiguous), /must carry one PAYMENT-REQUIRED/);
  assert.deepEqual(summarizeQuoteHeaders(reply), read);
});

test("the mounted Python parser and raw HTTP/1 capture count the same received bytes", async t => {
  const python = process.env.AIOHTTP_QUOTE_PYTHON;
  if (!python) return t.skip("AIOHTTP_QUOTE_PYTHON is unconfigured");
  const server = createServer(socket => {
    socket.on("data", () => socket.end(reply));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { value, ...wire } = summarizeQuoteHeaders(await receiveHeaderBlock(base, "/quote"));
  const { stdout } = await promisify(execFile)(python, ["python/aiohttp-quote-budget.py", base, "/quote"], { timeout: 5000 });
  assert.deepEqual(JSON.parse(stdout).responses, [wire]);
});
