import { admitCommerceJournal, noteJournalWrite, noteJournalFault } from "../commerce-journal-admission.mjs";
import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { digestResponseBytes } from "./digest.mjs";
import {
  SCHEMA,
  SETTLEMENT_CLASS,
  USEFULNESS_UNKNOWN,
  VALIDATOR_AUTHORITY,
  VALIDATOR_SOURCE,
  evaluateResponseBytes,
  PROHIBITED_INFERENCES,
} from "./classify.mjs";
import {
  HISTORICAL_VALIDATOR_VERDICT,
  PAID_EVIDENCE_FILENAME,
  PAID_EVIDENCE_ID_PATTERN,
  decodePaidSuccessEvidence,
  parseNdjson,
} from "./historical.mjs";
import { MAX_RESPONSE_BYTES, contractNameForResource } from "./contract.mjs";
import { canonicalSellerOutcome, deriveSellerOutcome } from "./seller-outcome.mjs";
import {
  MCP_DELIVERY_FILENAME,
  canonicalizeMcpDeliveryRecord,
} from "./mcp-delivery.mjs";
import {
  attachRecordObservation,
  bindDeliveryObservation,
  httpDeliveryEmissionAllowed,
  isSealedDeliveryObservation,
  observationPayload,
  recordObservation,
  sealDirectBytes,
} from "./observation.mjs";

export const VALIDATION_FILENAME = "http-response-validation.v1.ndjson";

export const VALIDATION_KEYS = Object.freeze([
  "capturedAt",
  "contractName",
  "counters",
  "deliveryClass",
  "merchantHttpStatus",
  "method",
  "paidEvidenceId",
  "payerClass",
  "prohibitedInferences",
  "recordId",
  "requestDigest",
  "resource",
  "responseByteLength",
  "responseDigest",
  "retainedByteLength",
  "schemaVersion",
  "settlementClass",
  "settlementReference",
  "usefulness",
  "validatorAuthority",
  "validatorSource",
  "validatorVerdict",
]);

const RECORD_ID_RE = /^hrv_[0-9a-f]{32}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const METHOD_RE = /^(GET|POST)$/;
const RESOURCE_RE = /^\/(extract|read|extract\/batch|lockfile-pin-delta|commerce\/seller-integrity-audit|defi\/morpho-position|data\/careers-board)$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const VERDICTS = new Set(["pass", "invalid", "unknown"]);
const SETTLEMENTS = new Set(Object.values(SETTLEMENT_CLASS));
const FORBIDDEN_SUBSTRINGS = [
  "payment-signature",
  "PAYMENT-SIGNATURE",
  "wallet_private",
  "BEGIN PRIVATE KEY",
  "?url=",
  "raw-query",
];
// Append accepts only the semantic projection produced with this live capture.
// This seal retains metadata, never the parsed body or transient bytes.
const observedOutcomes = new WeakMap();
function outcomeAppendBinding(record) {
  return JSON.stringify([
    record.method, record.resource, record.contractName, record.responseDigest,
    record.responseByteLength, record.retainedByteLength, record.merchantHttpStatus,
    record.validatorAuthority, record.validatorSource, record.validatorVerdict,
    record.deliveryClass, record.counters, record.outcomeSummaryStatus, record.outcomeSummary,
  ]);
}

async function appendPrivateLine(dir, filePath, canonical) {
  const plane = path.basename(filePath) === VALIDATION_FILENAME ? "http_validation" : "mcp_delivery";
  return admitCommerceJournal(dir, async () => {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
      await appendFile(filePath, `${JSON.stringify(canonical)}\n`, { encoding: "utf8", mode: 0o600 });
      noteJournalWrite(dir, plane, canonical);
      await chmod(filePath, 0o600).catch(() => {});
      return canonical;
    } catch (error) {
      noteJournalFault(dir, [plane]);
      throw error;
    }
  });
}

export function openStore(dir) {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new Error("store directory is required");
  }
  const validationPath = path.join(dir, VALIDATION_FILENAME);
  const historicalPath = path.join(dir, PAID_EVIDENCE_FILENAME);
  const mcpDeliveryPath = path.join(dir, MCP_DELIVERY_FILENAME);
  return {
    dir,
    validationPath,
    historicalPath,
    mcpDeliveryPath,
    async appendValidation(record) {
      if (!httpDeliveryEmissionAllowed(record?.paidEvidenceId, recordObservation(record))) {
        throw new Error("retained output is absent for this paid evidence id");
      }
      const changedOutcome = (Object.hasOwn(record, "outcomeSummary") || Object.hasOwn(record, "outcomeSummaryStatus"))
        && observedOutcomes.get(record) !== outcomeAppendBinding(record);
      const canonical = canonicalizeValidationRecord(changedOutcome
        ? { ...record, outcomeSummaryStatus: "invalid", outcomeSummary: null }
        : record);
      return appendPrivateLine(dir, validationPath, canonical);
    },
    async appendMcpDelivery(record) {
      const observation = recordObservation(record);
      if (!httpDeliveryEmissionAllowed(record?.paidEvidenceId, observation)) {
        throw new Error("retained output is absent for this paid evidence id");
      }
      if (observation.source !== "mcp_tool_result" || observation.tool !== "morpho_position") {
        throw new Error("retained output is absent for this paid evidence id");
      }
      const canonical = canonicalizeMcpDeliveryRecord(record);
      return appendPrivateLine(dir, mcpDeliveryPath, canonical);
    },
    async readMcpDeliveries() {
      const text = await readFile(mcpDeliveryPath, "utf8").catch((error) => (
        error?.code === "ENOENT" ? "" : Promise.reject(error)
      ));
      const rows = [];
      for (const row of parseNdjson(text)) {
        if (row?._unparseable) continue;
        try {
          rows.push(canonicalizeMcpDeliveryRecord(row));
        } catch {
          // A row that cannot be canonicalized does not attach.
        }
      }
      return rows;
    },
    async readHistorical({ currentValidatorVerdict } = {}) {
      void currentValidatorVerdict;
      const text = await readFile(historicalPath, "utf8").catch((error) => (
        error?.code === "ENOENT" ? "" : Promise.reject(error)
      ));
      const rows = parseNdjson(text);
      return rows.map((row) => {
        if (row?._unparseable) {
          return { kind: "unparseable", retained: true, row: null };
        }
        const decoded = decodePaidSuccessEvidence(row);
        if (decoded) {
          return { kind: decoded.v === 1 ? "historical_v1_not_checked" : "paid_success_v2_not_checked", retained: true, row: decoded };
        }
        return { kind: "non_historical", retained: true, row };
      });
    },
    async readValidations() {
      const text = await readFile(validationPath, "utf8").catch((error) => (
        error?.code === "ENOENT" ? "" : Promise.reject(error)
      ));
      const rows = [];
      for (const row of parseNdjson(text)) {
        if (row?._unparseable) continue;
        try {
          rows.push(canonicalizeValidationRecord(row));
        } catch {
          // Incomplete or pre-identity rows never attach to a purchase.
        }
      }
      return rows;
    },
    async join({ currentValidatorVerdict } = {}) {
      const historical = await this.readHistorical({ currentValidatorVerdict });
      const validations = await this.readValidations();
      const byId = new Map();
      for (const item of historical) {
        if (item.kind !== "historical_v1_not_checked" && item.kind !== "paid_success_v2_not_checked") continue;
        const id = item.row.id;
        if (byId.has(id)) continue;
        byId.set(id, { historical: item.row, validations: [] });
      }
      for (const validation of validations) {
        const id = validation.paidEvidenceId;
        if (!id || !PAID_EVIDENCE_ID_PATTERN.test(id)) continue;
        const existing = byId.get(id);
        if (!existing) continue;
        if (!validationAttachesToHistorical(validation, existing.historical)) continue;
        existing.validations.push(validation);
      }
      return [...byId.values()];
    },
  };
}

export function recordFromObservedResponse({
  method,
  resource,
  responseBytes,
  merchantHttpStatus,
  settlementClass,
  settlementReference = null,
  payerClass = "unclassified",
  capturedAt,
  recordId,
  paidEvidenceId,
  requestDigest = null,
  responseDigest,
  responseByteLength,
  observation = null,
} = {}) {
  const supplied = Buffer.from(responseBytes || []);
  const sealed = Boolean(observation && isSealedDeliveryObservation(observation));
  if (observation && !sealed) {
    throw new Error("retained output is absent for this paid evidence id");
  }
  let digest;
  let actualLength;
  let retained;
  let boundObservation;
  if (sealed) {
    if (observation.paidEvidenceId && observation.paidEvidenceId !== paidEvidenceId) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    digest = observation.responseDigest;
    actualLength = observation.responseByteLength;
    if (!Number.isInteger(actualLength) || actualLength < 0 || actualLength < supplied.length) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    if (typeof responseDigest === "string" && responseDigest !== digest) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    if (Number.isInteger(responseByteLength) && responseByteLength !== actualLength) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    if (actualLength === supplied.length && digest !== digestResponseBytes(supplied)) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    if (actualLength !== supplied.length && observation.source !== "http_response_capture") {
      throw new Error("retained output is absent for this paid evidence id");
    }
    const payload = observationPayload(observation);
    if (payload && payload.length === supplied.length && !payload.equals(supplied)) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    retained = supplied.length > MAX_RESPONSE_BYTES ? supplied.subarray(0, MAX_RESPONSE_BYTES) : supplied;
    boundObservation = bindDeliveryObservation(observation, { paidEvidenceId });
    if (!boundObservation) throw new Error("retained output is absent for this paid evidence id");
  } else {
    if (typeof responseDigest === "string" && responseDigest !== digestResponseBytes(supplied)) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    if (Number.isInteger(responseByteLength) && responseByteLength !== supplied.length) {
      throw new Error("retained output is absent for this paid evidence id");
    }
    actualLength = supplied.length;
    digest = digestResponseBytes(supplied);
    retained = supplied.length > MAX_RESPONSE_BYTES ? supplied.subarray(0, MAX_RESPONSE_BYTES) : supplied;
    boundObservation = sealDirectBytes({
      paidEvidenceId,
      responseDigest: digest,
      responseByteLength: actualLength,
      method,
      resource,
      payload: retained,
    });
    if (!boundObservation) throw new Error("retained output is absent for this paid evidence id");
  }
  const evaluated = evaluateResponseBytes({
    method,
    resource,
    responseBytes: retained,
    merchantHttpStatus,
    settlementClass,
    settlementReference,
    payerClass,
    capturedAt,
    recordId,
    responseByteLength: actualLength,
  });
  const fields = {
    schemaVersion: SCHEMA,
    recordId: recordId || makeRecordId(),
    capturedAt: capturedAt || new Date().toISOString(),
    method,
    resource,
    paidEvidenceId,
    requestDigest: requestDigest || null,
    contractName: evaluated.contractName || contractNameForResource(resource),
    responseDigest: digest,
    responseByteLength: actualLength,
    retainedByteLength: retained.length,
    merchantHttpStatus: evaluated.merchantHttpStatus,
    settlementClass,
    settlementReference,
    payerClass,
    validatorVerdict: evaluated.validatorVerdict,
    validatorAuthority: VALIDATOR_AUTHORITY,
    validatorSource: VALIDATOR_SOURCE,
    deliveryClass: evaluated.deliveryClass,
    usefulness: USEFULNESS_UNKNOWN,
    counters: evaluated.counters,
    prohibitedInferences: [...PROHIBITED_INFERENCES],
  };
  const foreignObservation = sealed && (observation.method !== method || observation.httpResource !== resource
    || !["observed_response_bytes", "http_response_capture"].includes(observation.source));
  const outcome = foreignObservation && resource === "/commerce/seller-integrity-audit"
    ? { outcomeSummaryStatus: "invalid", outcomeSummary: null }
    : deriveSellerOutcome(evaluated, fields);
  const canonical = canonicalizeValidationRecord({ ...fields, ...outcome });
  if (Object.hasOwn(canonical, "outcomeSummary")) observedOutcomes.set(canonical, outcomeAppendBinding(canonical));
  return attachRecordObservation(canonical, boundObservation);
}

export function canonicalizeValidationRecord(value) {
  if (!isPlainObject(value)) throw new Error("validation record must be a plain object");
  const canonical = {
    schemaVersion: value.schemaVersion,
    recordId: value.recordId,
    capturedAt: value.capturedAt,
    method: value.method,
    resource: value.resource,
    paidEvidenceId: value.paidEvidenceId,
    requestDigest: value.requestDigest ?? null,
    contractName: value.contractName,
    responseDigest: value.responseDigest,
    responseByteLength: value.responseByteLength,
    retainedByteLength: value.retainedByteLength,
    merchantHttpStatus: value.merchantHttpStatus,
    settlementClass: value.settlementClass,
    settlementReference: value.settlementReference ?? null,
    payerClass: value.payerClass,
    validatorVerdict: value.validatorVerdict,
    validatorAuthority: value.validatorAuthority,
    validatorSource: value.validatorSource,
    deliveryClass: value.deliveryClass,
    usefulness: value.usefulness,
    counters: {
      schemaErrors: counterOrDefault(value.counters?.schemaErrors),
      requiredPresent: counterOrDefault(value.counters?.requiredPresent),
      truncateMarks: counterOrDefault(value.counters?.truncateMarks),
      sourceRefusalMarks: counterOrDefault(value.counters?.sourceRefusalMarks),
    },
    prohibitedInferences: Array.isArray(value.prohibitedInferences)
      ? [...value.prohibitedInferences]
      : [...PROHIBITED_INFERENCES],
  };
  Object.assign(canonical, canonicalSellerOutcome({ ...canonical,
    ...(Object.hasOwn(value, "outcomeSummary") ? { outcomeSummary: value.outcomeSummary } : {}),
    ...(Object.hasOwn(value, "outcomeSummaryStatus") ? { outcomeSummaryStatus: value.outcomeSummaryStatus } : {}),
  }));
  assertValidationRecord(canonical);
  return canonical;
}

export function assertValidationRecord(value) {
  const keys = Object.keys(value).filter((key) => key !== "outcomeSummary" && key !== "outcomeSummaryStatus").sort();
  if (keys.length !== VALIDATION_KEYS.length || keys.some((key, i) => key !== VALIDATION_KEYS[i])) {
    throw new Error("validation record has unexpected keys");
  }
  if (value.schemaVersion !== SCHEMA) throw new Error("unsupported validation schema");
  const outcome = canonicalSellerOutcome(value);
  if (Object.hasOwn(value, "outcomeSummary") || Object.hasOwn(value, "outcomeSummaryStatus")) {
    if (JSON.stringify(outcome.outcomeSummary) !== JSON.stringify(value.outcomeSummary)
      || outcome.outcomeSummaryStatus !== value.outcomeSummaryStatus) throw new Error("invalid outcome summary");
  }
  if (!RECORD_ID_RE.test(value.recordId)) throw new Error("invalid recordId");
  if (!ISO_RE.test(value.capturedAt)) throw new Error("invalid capturedAt");
  if (!METHOD_RE.test(value.method)) throw new Error("invalid method");
  if (!RESOURCE_RE.test(value.resource)) throw new Error("invalid resource");
  if (typeof value.contractName !== "string" || value.contractName.length < 8) {
    throw new Error("invalid contractName");
  }
  if (!DIGEST_RE.test(value.responseDigest)) throw new Error("invalid responseDigest");
  if (!PAID_EVIDENCE_ID_PATTERN.test(value.paidEvidenceId)) throw new Error("invalid paidEvidenceId");
  if (value.requestDigest !== null && !DIGEST_RE.test(value.requestDigest)) throw new Error("invalid requestDigest");
  requireFiniteInteger(value.responseByteLength, "responseByteLength", 0, Number.MAX_SAFE_INTEGER);
  requireFiniteInteger(value.retainedByteLength, "retainedByteLength", 0, MAX_RESPONSE_BYTES);
  if (value.retainedByteLength > value.responseByteLength) {
    throw new Error("retainedByteLength cannot exceed responseByteLength");
  }
  if (value.merchantHttpStatus !== null) {
    requireFiniteInteger(value.merchantHttpStatus, "merchantHttpStatus", 100, 599);
  }
  if (!SETTLEMENTS.has(value.settlementClass)) throw new Error("invalid settlementClass");
  if (value.settlementReference !== null && !TX_RE.test(value.settlementReference)) {
    throw new Error("invalid settlementReference");
  }
  if (typeof value.payerClass !== "string") throw new Error("invalid payerClass");
  if (!VERDICTS.has(value.validatorVerdict)) throw new Error("invalid validatorVerdict");
  if (value.validatorAuthority !== VALIDATOR_AUTHORITY) throw new Error("invalid validatorAuthority");
  if (value.validatorSource !== VALIDATOR_SOURCE) throw new Error("invalid validatorSource");
  if (typeof value.deliveryClass !== "string") throw new Error("invalid deliveryClass");
  if (value.usefulness !== USEFULNESS_UNKNOWN) throw new Error("usefulness must remain unknown");
  const counterKeys = Object.keys(value.counters).sort();
  const expectedCounters = ["requiredPresent", "schemaErrors", "sourceRefusalMarks", "truncateMarks"];
  if (counterKeys.length !== expectedCounters.length || counterKeys.some((key, i) => key !== expectedCounters[i])) {
    throw new Error("validation counters have unexpected keys");
  }
  for (const name of expectedCounters) {
    requireFiniteInteger(value.counters[name], `counter ${name}`, 0, 99);
  }
  if (!Array.isArray(value.prohibitedInferences) || value.prohibitedInferences.length < 4) {
    throw new Error("prohibitedInferences required");
  }
  const serialized = JSON.stringify(value);
  for (const needle of FORBIDDEN_SUBSTRINGS) {
    if (serialized.includes(needle)) throw new Error("validation record retained a forbidden secret class");
  }
  if (value.validatorVerdict === HISTORICAL_VALIDATOR_VERDICT) {
    throw new Error("new records must not reuse historical not_checked");
  }
}

export function validationAttachesToHistorical(validation, historical) {
  if (!validation || !historical) return false;
  if (validation.paidEvidenceId !== historical.id) return false;
  if (validation.responseDigest !== historical.responseDigest) return false;
  if (validation.method !== historical.method) return false;
  if (validation.resource !== historical.route) return false;
  if (validation.settlementReference) {
    if (!historical.settlementReference) return false;
    if (String(validation.settlementReference).toLowerCase() !== String(historical.settlementReference).toLowerCase()) {
      return false;
    }
  }
  if (validation.requestDigest && validation.requestDigest !== historical.requestDigest) return false;
  return true;
}

function makeRecordId() {
  return `hrv_${randomUUID().replaceAll("-", "")}`;
}

function counterOrDefault(value) {
  if (value === undefined) return 0;
  requireFiniteInteger(value, "counter", 0, 99);
  return value;
}

function requireFiniteInteger(value, label, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`invalid ${label}`);
  }
  if (value < min || value > max) throw new Error(`invalid ${label}`);
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
