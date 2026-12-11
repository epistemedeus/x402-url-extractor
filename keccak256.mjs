// Ethereum Keccak-256 (pad 0x01). This is not NIST SHA3-256 (pad 0x06).

const MASK = (1n << 64n) - 1n;
const RC = Object.freeze([
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
]);
const ROTC = Object.freeze([1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44]);
const PILN = Object.freeze([10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1]);

export const ERC8004_RESPONSE_HASH_HEADER = "X-ERC8004-Response-Hash";

function rotl(value, bits) {
  return ((value << BigInt(bits)) | (value >> BigInt(64 - bits))) & MASK;
}

function keccakF(state) {
  const lane = new Array(5);
  for (let round = 0; round < 24; round += 1) {
    for (let x = 0; x < 5; x += 1) {
      lane[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x += 1) {
      const mixed = lane[(x + 4) % 5] ^ rotl(lane[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) state[y + x] = (state[y + x] ^ mixed) & MASK;
    }
    let current = state[1];
    for (let i = 0; i < 24; i += 1) {
      const index = PILN[i];
      const next = state[index];
      state[index] = rotl(current, ROTC[i]);
      current = next;
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x += 1) lane[x] = state[y + x];
      for (let x = 0; x < 5; x += 1) {
        state[y + x] = (lane[x] ^ ((~lane[(x + 1) % 5]) & lane[(x + 2) % 5])) & MASK;
      }
    }
    state[0] = (state[0] ^ RC[round]) & MASK;
  }
}

function absorb(state, bytes, offset, rate) {
  for (let index = 0; index < rate; index += 8) {
    let value = 0n;
    for (let byte = 0; byte < 8; byte += 1) {
      value |= BigInt(bytes[offset + index + byte]) << BigInt(8 * byte);
    }
    state[index / 8] = (state[index / 8] ^ value) & MASK;
  }
}

export function keccak256(data) {
  const input = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const rate = 136;
  const state = Array.from({ length: 25 }, () => 0n);
  let offset = 0;
  while (offset + rate <= input.length) {
    absorb(state, input, offset, rate);
    keccakF(state);
    offset += rate;
  }
  const block = Buffer.alloc(rate);
  input.copy(block, 0, offset);
  const rest = input.length - offset;
  block[rest] ^= 0x01;
  block[rate - 1] ^= 0x80;
  absorb(state, block, 0, rate);
  keccakF(state);
  const out = Buffer.alloc(32);
  for (let index = 0; index < 4; index += 1) {
    let value = state[index];
    for (let byte = 0; byte < 8; byte += 1) {
      out[index * 8 + byte] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return out;
}

export function keccak256Hex(data) {
  return keccak256(data).toString("hex");
}

export function keccak256Prefixed(data) {
  return `0x${keccak256Hex(data)}`;
}

function exposeHeader(current) {
  const names = String(current || "").split(",").map((part) => part.trim()).filter(Boolean);
  if (!names.some((name) => name.toLowerCase() === ERC8004_RESPONSE_HASH_HEADER.toLowerCase())) {
    names.push(ERC8004_RESPONSE_HASH_HEADER);
  }
  return names.join(", ");
}

// Hash the exact bytes written. The digest stays in the header, never in the body.
export function writeErc8004Json(res, statusCode, value) {
  const body = Buffer.from(JSON.stringify(value));
  const hash = keccak256Prefixed(body);
  res.status(statusCode);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(body.length));
  res.setHeader(ERC8004_RESPONSE_HASH_HEADER, hash);
  res.setHeader("Access-Control-Expose-Headers", exposeHeader(res.getHeader("Access-Control-Expose-Headers")));
  if (!res.getHeader("Cache-Control")) res.setHeader("Cache-Control", "no-store");
  res.end(body);
  return hash;
}
