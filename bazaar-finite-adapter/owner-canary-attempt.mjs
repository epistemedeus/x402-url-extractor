import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const PURPOSE_PATTERN = /^[A-Za-z0-9._~-]{16,128}$/;

function assertPrivateOwnedDirectory(dirPath) {
  const lexical = path.resolve(dirPath);
  const resolved = realpathSync.native(dirPath);
  if (lexical !== resolved) throw new Error("OWNER_CANARY_ATTEMPT_DIR must not contain symlinks");
  const entry = lstatSync(dirPath);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("OWNER_CANARY_ATTEMPT_DIR must be a real directory");
  if (typeof process.getuid === "function" && entry.uid !== process.getuid()) {
    throw new Error("OWNER_CANARY_ATTEMPT_DIR must be owned by the current user");
  }
  if ((entry.mode & 0o077) !== 0) throw new Error("OWNER_CANARY_ATTEMPT_DIR must have mode 0700 or stricter");
}

function durableExclusiveJson(filePath, value) {
  const fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dirFd = openSync(path.dirname(filePath), constants.O_RDONLY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

export function beginOwnerCanaryAttempt({
  purposeId,
  attemptDir,
  target,
  network,
  asset,
  amountAtomic,
  recipient,
  challengeDigest,
  startedAt = new Date().toISOString(),
}) {
  if (!PURPOSE_PATTERN.test(String(purposeId || ""))) {
    throw new Error("OWNER_CANARY_PURPOSE_ID must match [A-Za-z0-9._~-]{16,128}");
  }
  if (!path.isAbsolute(String(attemptDir || ""))) {
    throw new Error("OWNER_CANARY_ATTEMPT_DIR must be an absolute private directory");
  }
  mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
  assertPrivateOwnedDirectory(attemptDir);
  if (!/^[a-f0-9]{64}$/.test(String(challengeDigest || ""))) {
    throw new Error("owner canary requires a canonical challenge digest");
  }
  const attemptPath = path.join(attemptDir, `${purposeId}.attempt.json`);
  durableExclusiveJson(attemptPath, {
    schemaVersion: "samedaydesk.owner-canary-attempt.v1",
    purposeId,
    state: "attempt_started",
    startedAt,
    target,
    network,
    asset,
    amountAtomic,
    recipient,
    challengeDigest,
  });
  return Object.freeze({ purposeId, marker: purposeId, attemptPath });
}

function readPrivateAdmission(attemptPath) {
  if (!/^[A-Za-z0-9._~-]+\.attempt\.json$/.test(path.basename(String(attemptPath || "")))) {
    throw new Error("invalid owner-canary attempt path");
  }
  const entry = lstatSync(attemptPath);
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("owner-canary admission must be a regular file");
  if (typeof process.getuid === "function" && statSync(attemptPath).uid !== process.getuid()) {
    throw new Error("owner-canary admission must be owned by the current user");
  }
  if ((entry.mode & 0o077) !== 0) throw new Error("owner-canary admission must be private");
  const admissionBytes = readFileSync(attemptPath);
  const admission = JSON.parse(admissionBytes.toString("utf8"));
  if (admission?.schemaVersion !== "samedaydesk.owner-canary-attempt.v1" || admission?.state !== "attempt_started") {
    throw new Error("owner-canary admission record is invalid");
  }
  return { admission, admissionBytes };
}

export function recordOwnerCanaryTerminal({ attemptPath, state, httpStatus, bodySha256 = null }) {
  if (!new Set(["paid_response_received", "known_no_settlement", "settlement_unknown"]).has(state)) throw new Error("invalid owner-canary terminal state");
  const { admission, admissionBytes } = readPrivateAdmission(attemptPath);
  const resultPath = attemptPath.replace(/\.attempt\.json$/, ".result.json");
  durableExclusiveJson(resultPath, {
    schemaVersion: "samedaydesk.owner-canary-result.v1",
    purposeId: admission.purposeId,
    attemptSha256: createHash("sha256").update(admissionBytes).digest("hex"),
    state,
    httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
    bodySha256,
    recordedAt: new Date().toISOString(),
  });
  return resultPath;
}

// Durable ambiguity boundary: persisted before the only signed transport invocation.
export function recordOwnerCanarySend({ attemptPath, orderRequest }) {
  const { admission, admissionBytes } = readPrivateAdmission(attemptPath);
  const sendPath = attemptPath.replace(/\.attempt\.json$/, ".send.json");
  durableExclusiveJson(sendPath, {
    schemaVersion: "samedaydesk.owner-canary-send.v1", purposeId: admission.purposeId,
    state: "settlement_unknown", recordedAt: new Date().toISOString(),
    ...(orderRequest && {orderRequest, attemptSha256:createHash("sha256").update(admissionBytes).digest("hex")}),
  });
  return sendPath;
}

export function readOwnerOrderRequest({ attemptDir, purposeId, target, amountAtomic, recipient, asset, network }) {
  if (!PURPOSE_PATTERN.test(purposeId) || !path.isAbsolute(String(attemptDir || ""))) throw Error("invalid owner order journal");
  try {
    assertPrivateOwnedDirectory(attemptDir);
    const prefix = path.join(attemptDir, purposeId);
    const {admission, admissionBytes} = readPrivateAdmission(prefix + ".attempt.json");
    if (admission.target !== target || admission.amountAtomic !== amountAtomic || admission.recipient !== recipient ||
        admission.asset !== asset || admission.network !== network) throw Error("owner order admission changed");
    const file = prefix + ".send.json";
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) || info.size > 4096 ||
        (typeof process.getuid === "function" && info.uid !== process.getuid())) throw Error("invalid owner order send journal");
    const sent = JSON.parse(readFileSync(file,"utf8"));
    if (sent.purposeId !== purposeId || sent.state !== "settlement_unknown") throw Error("invalid send journal");
    if (!sent.orderRequest) return null;
    if (sent.attemptSha256 !== createHash("sha256").update(admissionBytes).digest("hex")) throw Error("owner order send binding changed");
    return sent.orderRequest;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
