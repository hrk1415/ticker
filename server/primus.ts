/**
 * Primus zkTLS integration core for Quorum.
 *
 * Primus (https://primuslabs.xyz) issues zkTLS attestations: a signed record
 * that a specific HTTPS request returned specific JSON fields. This module
 * speaks Primus's exact EVM attestation format (the same encoding as
 * `@primuslabs/zktls-core-sdk` / `zktls-contracts`):
 *
 *   encodeAttestation = keccak256(solidityPack(
 *     ["address", "bytes32", "bytes32", "string", "string", "uint64", "string"],
 *     [recipient, encodeRequest(request), encodeResponse(reponseResolve),
 *      data, attConditions, timestamp, additionParams]))
 *
 * Two attestors can sign in that format:
 *
 *  - "primus-network": the real `@primuslabs/zktls-core-sdk`, used when
 *    PRIMUS_APP_ID and PRIMUS_APP_SECRET are configured. Production Primus
 *    attestations are signed by the PADO attestor address built into the SDK.
 *  - "local": a demo attestor bundled with this project. It performs the same
 *    real HTTPS fetch, extracts the same JSON fields, checks the same
 *    conditions and signs the identical digest with an Ethereum key derived
 *    from a public string (clearly not a secret). It keeps every demo usable
 *    without Primus credentials; set PRIMUS_STRICT=1 to disable the fallback.
 *
 * Attestations from either attestor are verified with the same recovery
 * logic, and the UI always states which attestor signed a proof.
 */
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { utils } from "ethers";
import type {
  PrimusAttestation,
  PrimusMode,
  PrimusNetworkRequest,
  PrimusResponseResolve,
  PrimusSignerKind,
  PrimusVerification,
} from "../src/lib/types";

/** Attestor addresses built into `@primuslabs/zktls-core-sdk` (production / test). */
export const PRIMUS_PADO_ADDRESS = utils.getAddress("0x5Ed3176045F68617B0958a61ac1868875C98C14d");
export const PRIMUS_TEST_PADO_ADDRESS = utils.getAddress("0xe02bd7a6c8aa401189aebb5bad755c2610940a73");

export const PRIMUS_NETWORK_LABEL = "Primus Network zkTLS";
export const LOCAL_ATTESTOR_LABEL = "Local Primus-format attestor (demo)";
export const LOCAL_ATTESTOR_URL = "local://primus-format-attestor";

const DEFAULT_TIMEOUT_MS = 60_000;
const LOCAL_FETCH_TIMEOUT_MS = 20_000;
const TRANSIENT_BLOCK_MS = 30_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

export type AlgoMode = "auto" | "native" | "wasm";
export type AttModeType = "mpctls" | "proxytls";

export interface AttestCondition {
  field: string;
  op: string;
  value: string;
}

/** One group of conditions per attested request (Primus's attConditions shape). */
export type AttestConditions = AttestCondition[][];

export interface AttestRequestInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface AttestInput {
  request: AttestRequestInput;
  resolves: PrimusResponseResolve[];
  conditions?: AttestConditions;
  /** EVM address the attestation is issued to. */
  recipient: string;
  additionParams?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface AttestOutcome {
  attestation: PrimusAttestation;
  verification: PrimusVerification;
  mode: PrimusMode;
  modeLabel: string;
  attestorAddress: string;
  fallbackReason: string | null;
}

export class AttestorError extends Error {
  readonly code: string;
  readonly upstreamStatus?: number;

  constructor(message: string, code = "attestation_failed", upstreamStatus?: number) {
    super(message);
    this.name = "AttestorError";
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

interface TrustedSigner {
  address: string;
  kind: PrimusSignerKind;
}

interface ResolvedAttestInput extends AttestInput {
  request: Required<AttestRequestInput>;
  conditions: AttestConditions;
  additionParams: Record<string, unknown>;
  timeoutMs: number;
}

// ------------------------------------------------------------------- helpers

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deterministic EVM address derived from a domain-separated seed. */
export function addressFromSeed(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 40);
  return utils.getAddress(`0x${hex}`);
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

/** Resolve a JSONPath-like expression ($.a.b[0]["c"]) against parsed JSON. */
export function readJsonPath(root: unknown, parsePath: string): unknown {
  const expression = parsePath.trim();
  if (!expression.startsWith("$")) return undefined;
  let cursor: unknown = root;
  let index = 1;

  while (index < expression.length) {
    const char = expression[index];
    if (char === ".") {
      index += 1;
      const start = index;
      while (index < expression.length && expression[index] !== "." && expression[index] !== "[") {
        index += 1;
      }
      const key = expression.slice(start, index);
      if (!key || cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) {
        return undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(cursor, key)) return undefined;
      cursor = (cursor as Record<string, unknown>)[key];
      continue;
    }
    if (char === "[") {
      const end = expression.indexOf("]", index);
      if (end < 0) return undefined;
      const token = expression.slice(index + 1, end).trim();
      index = end + 1;
      if (/^\d+$/.test(token)) {
        if (!Array.isArray(cursor)) return undefined;
        cursor = cursor[Number(token)];
        continue;
      }
      const quoted =
        (token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith("'") && token.endsWith("'"));
      if (!quoted) return undefined;
      const key = token.slice(1, -1);
      if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(cursor, key)) return undefined;
      cursor = (cursor as Record<string, unknown>)[key];
      continue;
    }
    return undefined;
  }

  return cursor;
}

function parseConditionGroups(raw: unknown): AttestCondition[][] | null {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return [];
  // Accept Primus's grouped shape [[{...}]] as well as a flat [{...}] list.
  const groups: unknown[] = Array.isArray(raw[0]) ? raw : [raw];
  const parsed: AttestCondition[][] = [];
  for (const group of groups) {
    if (!Array.isArray(group)) return null;
    const items: AttestCondition[] = [];
    for (const item of group) {
      if (!isRecord(item)) return null;
      if (typeof item.field !== "string" && typeof item.key !== "string") return null;
      const field = typeof item.field === "string" ? item.field : String(item.key);
      const op = typeof item.op === "string" ? item.op : "=";
      const rawValue = item.value;
      const value = rawValue === undefined || rawValue === null ? "" : String(rawValue);
      items.push({ field, op, value });
    }
    parsed.push(items);
  }
  return parsed;
}

function valuesEqual(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  const left = Number(actual);
  const right = Number(expected);
  return Number.isFinite(left) && Number.isFinite(right) && left === right;
}

function checkCondition(value: unknown, op: string, expected: string): boolean {
  const normalized = op.trim().toUpperCase();
  if (normalized === "" || normalized === "REVEAL" || normalized.startsWith("REVEAL_")) return true;
  if (value === undefined || value === null) return false;
  const actual = typeof value === "object" ? JSON.stringify(value) : String(value);
  switch (normalized) {
    case "=":
    case "==":
    case "EQ":
    case "STREQ":
      return valuesEqual(actual, expected);
    case "!=":
    case "NEQ":
    case "STRNEQ":
      return !valuesEqual(actual, expected);
    case ">":
    case ">=":
    case "<":
    case "<=": {
      const left = Number(actual);
      const right = Number(expected);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
      if (normalized === ">") return left > right;
      if (normalized === ">=") return left >= right;
      if (normalized === "<") return left < right;
      return left <= right;
    }
    default:
      return false;
  }
}

function lookupConditionValue(
  data: Record<string, unknown>,
  field: string,
  pathToKey: Map<string, string>,
): unknown {
  if (Object.prototype.hasOwnProperty.call(data, field)) {
    return data[field];
  }
  const mappedKey = pathToKey.get(field.trim());
  if (mappedKey !== undefined && Object.prototype.hasOwnProperty.call(data, mappedKey)) {
    return data[mappedKey];
  }
  return readJsonPath(data, field);
}

/** Check every condition against the revealed data fields. */
export function evaluateConditions(
  data: Record<string, unknown>,
  conditions: AttestConditions | string | null | undefined,
  resolves?: PrimusResponseResolve[],
): { ok: boolean; problems: string[] } {
  let groups = conditions;
  if (typeof groups === "string") {
    let parsed: unknown;
    try {
      parsed = groups.trim() === "" ? [] : JSON.parse(groups);
    } catch {
      return { ok: false, problems: ["attConditions is not valid JSON"] };
    }
    const normalized = parseConditionGroups(parsed);
    if (normalized === null) return { ok: false, problems: ["attConditions has an unsupported shape"] };
    groups = normalized;
  }
  const pathToKey = new Map<string, string>();
  for (const resolve of resolves ?? []) {
    if (resolve.parsePath && resolve.keyName) {
      pathToKey.set(resolve.parsePath.trim(), resolve.keyName);
    }
  }
  const problems: string[] = [];
  for (const group of groups ?? []) {
    for (const item of group) {
      const value = lookupConditionValue(data, item.field, pathToKey);
      if (!checkCondition(value, item.op, item.value)) {
        problems.push(
          `Condition not met: ${item.field} ${item.op || "reveal"} ${JSON.stringify(item.value)}`,
        );
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

// ------------------------------------------------------- Primus EVM encoding

export function encodeRequest(request: PrimusNetworkRequest): string {
  return utils.keccak256(
    utils.solidityPack(
      ["string", "string", "string", "string"],
      [request.url, request.header, request.method, request.body],
    ),
  );
}

export function encodeResponse(resolves: PrimusResponseResolve[]): string {
  let encoded = "0x";
  for (const resolve of resolves) {
    encoded = utils.solidityPack(
      ["bytes", "string", "string", "string"],
      [encoded, resolve.keyName, resolve.parseType, resolve.parsePath],
    );
  }
  return utils.keccak256(encoded);
}

/** The exact digest Primus attestors sign (keccak256 over the packed fields). */
export function encodeAttestation(attestation: PrimusAttestation): string {
  return utils.keccak256(
    utils.solidityPack(
      ["address", "bytes32", "bytes32", "string", "string", "uint64", "string"],
      [
        attestation.recipient,
        encodeRequest(attestation.request),
        encodeResponse(attestation.reponseResolve),
        attestation.data,
        attestation.attConditions,
        attestation.timestamp,
        attestation.additionParams,
      ],
    ),
  );
}

/** Recover the attestor address from the first signature, as Primus does. */
export function recoverAttestor(attestation: PrimusAttestation): string {
  const signature = attestation.signatures[0];
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("Attestation signature must be a 65-byte hex string");
  }
  return utils.getAddress(utils.recoverAddress(encodeAttestation(attestation), signature));
}

function structureProblems(attestation: unknown): string[] {
  if (!isRecord(attestation)) return ["Attestation must be an object"];
  const problems: string[] = [];
  if (typeof attestation.recipient !== "string" || !utils.isAddress(attestation.recipient)) {
    problems.push("recipient is not a valid EVM address");
  }
  const request = attestation.request;
  if (!isRecord(request)) {
    problems.push("request is missing");
  } else {
    for (const key of ["url", "header", "method", "body"] as const) {
      if (typeof request[key] !== "string") problems.push(`request.${key} must be a string`);
    }
  }
  const resolves = attestation.reponseResolve;
  if (!Array.isArray(resolves)) {
    problems.push("reponseResolve must be an array");
  } else {
    resolves.forEach((resolve, index) => {
      if (
        !isRecord(resolve) ||
        typeof resolve.keyName !== "string" ||
        typeof resolve.parseType !== "string" ||
        typeof resolve.parsePath !== "string"
      ) {
        problems.push(`reponseResolve[${index}] is malformed`);
      }
    });
  }
  if (typeof attestation.data !== "string") problems.push("data must be a JSON string");
  if (typeof attestation.attConditions !== "string") problems.push("attConditions must be a string");
  if (typeof attestation.timestamp !== "number" || !Number.isFinite(attestation.timestamp)) {
    problems.push("timestamp must be a finite number");
  }
  if (typeof attestation.additionParams !== "string") problems.push("additionParams must be a string");
  if (
    !Array.isArray(attestation.signatures) ||
    attestation.signatures.length === 0 ||
    !attestation.signatures.every((signature) => typeof signature === "string")
  ) {
    problems.push("signatures must be a non-empty string array");
  }
  return problems;
}

/**
 * Verify an attestation the way Primus verifiers do: recover the signer from
 * the packed digest, require a trusted attestor, then re-check the data
 * against the attested conditions.
 */
export function verifyPrimusAttestation(
  attestation: PrimusAttestation,
  trustedSigners: TrustedSigner[],
): PrimusVerification {
  const problems = structureProblems(attestation);
  const checks = {
    structure: problems.length === 0,
    signature: false,
    trustedSigner: false,
    conditions: false,
  };
  let signer: string | null = null;
  let signerKind: PrimusSignerKind = "unknown";

  if (checks.structure) {
    try {
      signer = recoverAttestor(attestation);
      checks.signature = true;
      const match = trustedSigners.find(
        (trusted) => trusted.address.toLowerCase() === signer?.toLowerCase(),
      );
      if (match) {
        signerKind = match.kind;
        checks.trustedSigner = true;
      } else {
        problems.push(`Signer ${signer} is not a trusted attestor`);
      }
    } catch (error) {
      problems.push(`Signature could not be recovered: ${error instanceof Error ? error.message : "unknown error"}`);
    }

    let data: unknown;
    try {
      data = JSON.parse(attestation.data);
    } catch {
      data = null;
    }
    if (!isRecord(data)) {
      problems.push("data is not a JSON object");
    } else {
      const evaluated = evaluateConditions(data, attestation.attConditions, attestation.reponseResolve);
      checks.conditions = evaluated.ok;
      problems.push(...evaluated.problems);
    }
  }

  return {
    valid: checks.structure && checks.signature && checks.trustedSigner && checks.conditions,
    signer,
    signerKind,
    checks,
    problems,
  };
}

// ------------------------------------------------------------- local attestor

export function localAttestorKey(scope: string, overrideKey?: string): string {
  if (overrideKey && /^0x[0-9a-fA-F]{64}$/.test(overrideKey)) return overrideKey;
  // Publicly known, deterministic demo key. Never use it to hold value.
  return utils.keccak256(utils.toUtf8Bytes(`primus-local-demo-attestor:v1:${scope}`));
}

export interface LocalAttestorOptions {
  scope: string;
  privateKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
}

export class LocalAttestor {
  readonly address: string;
  private readonly privateKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly allowLoopbackHttp: boolean;

  constructor(options: LocalAttestorOptions) {
    this.privateKey = localAttestorKey(options.scope, options.privateKey);
    this.address = utils.computeAddress(new utils.SigningKey(this.privateKey).publicKey);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? LOCAL_FETCH_TIMEOUT_MS;
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? true;
  }

  private validateUrl(rawUrl: string): URL {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new AttestorError(`"${rawUrl}" is not a valid URL`, "invalid_request");
    }
    if (url.username || url.password) {
      throw new AttestorError("URLs with embedded credentials cannot be attested", "invalid_request");
    }
    if (url.protocol === "https:") return url;
    if (url.protocol === "http:" && this.allowLoopbackHttp && isLoopbackHost(url.hostname)) {
      return url;
    }
    throw new AttestorError("Only HTTPS URLs can be attested (HTTP is limited to loopback demos)", "invalid_request");
  }

  async attest(input: AttestInput): Promise<PrimusAttestation> {
    const requestUrl = this.validateUrl(input.request.url);
    const method = (input.request.method ?? "GET").toUpperCase();
    if (!HTTP_METHODS.has(method)) {
      throw new AttestorError(`Unsupported HTTP method: ${method}`, "invalid_request");
    }
    if (!Array.isArray(input.resolves) || input.resolves.length === 0) {
      throw new AttestorError("At least one response field must be resolved", "invalid_request");
    }
    for (const resolve of input.resolves) {
      if (!resolve.keyName || !resolve.parsePath) {
        throw new AttestorError("Every resolve needs a keyName and parsePath", "invalid_request");
      }
    }
    let recipient: string;
    try {
      recipient = utils.getAddress(input.recipient);
    } catch {
      throw new AttestorError("recipient must be a valid EVM address", "invalid_request");
    }

    const headers: Record<string, string> = { accept: "application/json" };
    for (const [key, value] of Object.entries(input.request.headers ?? {})) {
      headers[key.toLowerCase()] = value;
    }
    const body = method === "GET" || method === "HEAD" ? "" : (input.request.body ?? "");
    const header = JSON.stringify(headers);
    const requestedUrl = requestUrl.toString();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(input.timeoutMs ?? this.timeoutMs, this.timeoutMs));
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(requestedUrl, {
        method,
        headers,
        body: body === "" ? undefined : body,
        redirect: "follow",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AttestorError(
          `Upstream responded HTTP ${response.status}`,
          response.status === 404 ? "upstream_not_found" : "upstream_error",
          response.status,
        );
      }
      text = await response.text();
    } catch (error) {
      if (error instanceof AttestorError) throw error;
      if (controller.signal.aborted) {
        throw new AttestorError("Upstream request timed out", "upstream_timeout");
      }
      throw new AttestorError(
        `Upstream request failed: ${error instanceof Error ? error.message : "network error"}`,
        "upstream_unreachable",
      );
    } finally {
      clearTimeout(timer);
    }

    if (text.length > MAX_RESPONSE_BYTES) {
      throw new AttestorError("Upstream response is too large to attest", "upstream_error");
    }
    let parsedResponse: unknown;
    try {
      parsedResponse = JSON.parse(text);
    } catch {
      throw new AttestorError("Upstream did not return JSON", "upstream_invalid_response");
    }

    const data: Record<string, unknown> = {};
    for (const resolve of input.resolves) {
      const value = readJsonPath(parsedResponse, resolve.parsePath);
      if (value === undefined) {
        throw new AttestorError(
          `Field ${resolve.parsePath} was not found in the upstream response`,
          "resolve_failed",
        );
      }
      data[resolve.keyName] = value;
    }

    const conditions = input.conditions ?? [];
    const evaluated = evaluateConditions(data, conditions);
    if (!evaluated.ok) {
      throw new AttestorError(evaluated.problems.join("; "), "condition_failed");
    }

    const attestation: PrimusAttestation = {
      recipient,
      request: { url: requestedUrl, header, method, body },
      reponseResolve: input.resolves.map((resolve) => ({
        keyName: resolve.keyName,
        parseType: resolve.parseType,
        parsePath: resolve.parsePath,
      })),
      data: JSON.stringify(data),
      attConditions: JSON.stringify(conditions),
      timestamp: this.now(),
      additionParams: JSON.stringify(input.additionParams ?? {}),
      attestors: [{ attestorAddr: this.address, url: LOCAL_ATTESTOR_URL }],
      requestid: randomBytes(16).toString("hex"),
      signatures: [],
    };

    const digest = encodeAttestation(attestation);
    const signingKey = new utils.SigningKey(this.privateKey);
    attestation.signatures = [utils.joinSignature(signingKey.signDigest(digest))];
    return attestation;
  }
}

// ------------------------------------------------------------ attestor service

export interface PrimusServiceOptions {
  /** Names the local demo attestor key ("quorum", "refract", "lilt"). */
  scope: string;
  appId?: string;
  appSecret?: string;
  localPrivateKey?: string;
  /** Throw instead of falling back to the local attestor. */
  strict?: boolean;
  algoMode?: AlgoMode;
  attMode?: AttModeType;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface PrimusServiceStatus {
  scope: string;
  networkConfigured: boolean;
  strict: boolean;
  algoMode: AlgoMode;
  attMode: AttModeType;
  localAttestorAddress: string;
  padoAddress: string;
  padoTestAddress: string;
  /** Why requests are currently answered locally, when they are. */
  fallbackReason: string | null;
}

function normalizeRequestInput(input: AttestRequestInput): Required<AttestRequestInput> {
  const method = (input.method ?? "GET").toUpperCase();
  if (!HTTP_METHODS.has(method)) {
    throw new AttestorError(`Unsupported HTTP method: ${method}`, "invalid_request");
  }
  try {
    const url = new URL(input.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("bad protocol");
  } catch {
    throw new AttestorError(`"${input.url}" is not a valid HTTP(S) URL`, "invalid_request");
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.headers ?? {})) {
    headers[key] = value;
  }
  return { url: input.url, method, headers, body: input.body ?? "" };
}

function normalizeInput(input: AttestInput): ResolvedAttestInput {
  let recipient: string;
  try {
    recipient = utils.getAddress(input.recipient);
  } catch {
    throw new AttestorError("recipient must be a valid EVM address", "invalid_request");
  }
  return {
    ...input,
    recipient,
    request: normalizeRequestInput(input.request),
    conditions: input.conditions ?? [],
    additionParams: input.additionParams ?? {},
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

/** Convert an SDK attestation into the canonical Primus JSON shape. */
function normalizeSdkAttestation(
  raw: unknown,
  input: ResolvedAttestInput,
): PrimusAttestation {
  if (!isRecord(raw)) throw new AttestorError("Primus SDK returned an empty attestation", "primus_sdk_error");
  const rawRequest = isRecord(raw.request) ? raw.request : {};
  const stringField = (value: unknown, fallback: string): string => {
    if (typeof value === "string") return value;
    if (value === undefined || value === null) return fallback;
    return JSON.stringify(value);
  };
  const rawResolves = Array.isArray(raw.reponseResolve)
    ? raw.reponseResolve
    : Array.isArray(raw.responseResolve)
      ? raw.responseResolve
      : input.resolves;
  const resolves: PrimusResponseResolve[] = [];
  for (const item of rawResolves) {
    if (!isRecord(item)) continue;
    resolves.push({
      keyName: String(item.keyName ?? ""),
      parseType: String(item.parseType ?? ""),
      parsePath: String(item.parsePath ?? ""),
    });
  }
  const signatures = Array.isArray(raw.signatures)
    ? raw.signatures.filter((signature): signature is string => typeof signature === "string")
    : typeof raw.signature === "string"
      ? [raw.signature]
      : [];
  const attestation: PrimusAttestation = {
    recipient: typeof raw.recipient === "string" ? raw.recipient : input.recipient,
    request: {
      url: typeof rawRequest.url === "string" ? rawRequest.url : input.request.url,
      header: stringField(rawRequest.header, JSON.stringify(input.request.headers)),
      method: typeof rawRequest.method === "string" ? rawRequest.method.toUpperCase() : input.request.method,
      body: stringField(rawRequest.body, input.request.body),
    },
    reponseResolve: resolves,
    data: stringField(raw.data, JSON.stringify({})),
    attConditions: stringField(raw.attConditions, JSON.stringify(input.conditions)),
    timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Number(raw.timestamp ?? Date.now()),
    additionParams: stringField(raw.additionParams, JSON.stringify(input.additionParams)),
    signatures,
  };
  if (typeof raw.requestid === "string") attestation.requestid = raw.requestid;
  if (Array.isArray(raw.attestors)) {
    attestation.attestors = raw.attestors.flatMap((item) =>
      isRecord(item) && typeof item.attestorAddr === "string"
        ? [{ attestorAddr: item.attestorAddr, url: String(item.url ?? "") }]
        : [],
    );
  }
  return attestation;
}

/** Short, human-readable description of an SDK/network failure. */
export function describeError(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code !== undefined ? String(error.code) : "";
    const message = typeof error.message === "string" ? error.message : "";
    if (message && code && !message.includes(code)) return `${message} (${code})`;
    if (message) return message;
    if (code) return `error ${code}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function isCredentialFailure(error: unknown): boolean {
  const text = describeError(error);
  const code = isRecord(error) && error.code !== undefined ? String(error.code) : "";
  return (
    code === "-1002001" ||
    code === "-1002002" ||
    /invalid app (id|secret)/i.test(text) ||
    /app (id|secret) (is )?invalid/i.test(text)
  );
}

export class PrimusService {
  readonly scope: string;
  readonly strict: boolean;
  readonly algoMode: AlgoMode;
  readonly attMode: AttModeType;
  private readonly appId?: string;
  private readonly appSecret?: string;
  private readonly local: LocalAttestor;
  private readonly now: () => number;
  private readonly trusted: TrustedSigner[];

  private sdk: {
    init: (appId: string, appSecret: string, mode: AlgoMode) => Promise<unknown>;
    generateRequestParams: (request: unknown, resolves: unknown, recipient: string) => {
      setAttMode?: (mode: { algorithmType: AttModeType; resultType: "plain" | "cipher" }) => void;
      setAttConditions?: (conditions: AttestConditions) => void;
      setAdditionParams?: (params: string) => void;
    };
    startAttestation: (attRequest: unknown, options?: { timeout?: number }) => Promise<unknown>;
    verifyAttestation?: (attestation: unknown) => boolean;
  } | null = null;
  private sdkInit: Promise<NonNullable<PrimusService["sdk"]>> | null = null;
  private realQueue: Promise<unknown> = Promise.resolve();
  private blockedUntil = 0;
  private blockedReason: string | null = null;

  constructor(options: PrimusServiceOptions) {
    this.scope = options.scope;
    this.appId = options.appId?.trim() || undefined;
    this.appSecret = options.appSecret?.trim() || undefined;
    this.strict = options.strict ?? false;
    this.algoMode = options.algoMode ?? "wasm";
    this.attMode = options.attMode ?? "proxytls";
    this.now = options.now ?? (() => Date.now());
    this.local = new LocalAttestor({
      scope: options.scope,
      privateKey: options.localPrivateKey,
      fetchImpl: options.fetchImpl,
      now: this.now,
      allowLoopbackHttp: options.allowLoopbackHttp ?? true,
    });
    this.trusted = [
      { address: this.local.address, kind: "local" },
      { address: PRIMUS_PADO_ADDRESS, kind: "primus-network" },
      { address: PRIMUS_TEST_PADO_ADDRESS, kind: "primus-network" },
    ];
  }

  get networkConfigured(): boolean {
    return Boolean(this.appId && this.appSecret);
  }

  get localAddress(): string {
    return this.local.address;
  }

  status(): PrimusServiceStatus {
    let fallbackReason: string | null = null;
    if (!this.networkConfigured) {
      fallbackReason = "PRIMUS_APP_ID and PRIMUS_APP_SECRET are not configured.";
    } else if (this.blockedUntil > this.now() && this.blockedReason) {
      fallbackReason = this.blockedReason;
    }
    return {
      scope: this.scope,
      networkConfigured: this.networkConfigured,
      strict: this.strict,
      algoMode: this.algoMode,
      attMode: this.attMode,
      localAttestorAddress: this.local.address,
      padoAddress: PRIMUS_PADO_ADDRESS,
      padoTestAddress: PRIMUS_TEST_PADO_ADDRESS,
      fallbackReason,
    };
  }

  /** Close any cached SDK instance (used by tests and graceful shutdown). */
  async close(): Promise<void> {
    const sdk = this.sdk as { close?: () => Promise<void> } | null;
    this.sdk = null;
    this.sdkInit = null;
    if (sdk && typeof sdk.close === "function") {
      try {
        await sdk.close();
      } catch {
        // The WASM backend occasionally rejects during teardown; nothing to do.
      }
    }
  }

  verify(attestation: PrimusAttestation): PrimusVerification {
    return verifyPrimusAttestation(attestation, this.trusted);
  }

  /** Ask Primus Network via the official SDK (serialized, one proof at a time). */
  private async generateWithSdk(input: ResolvedAttestInput): Promise<PrimusAttestation> {
    const run = async (): Promise<PrimusAttestation> => {
      if (!this.appId || !this.appSecret) {
        throw new Error("PRIMUS_APP_ID and PRIMUS_APP_SECRET are not configured");
      }
      const sdk = await this.ensureSdk(this.appId, this.appSecret);
      const attRequest = sdk.generateRequestParams(
        {
          url: input.request.url,
          method: input.request.method,
          header: input.request.headers,
          body: input.request.body,
        },
        input.resolves,
        input.recipient,
      );
      if (typeof attRequest.setAttMode === "function") {
        attRequest.setAttMode({ algorithmType: this.attMode, resultType: "plain" });
      }
      if (input.conditions.length > 0 && typeof attRequest.setAttConditions === "function") {
        attRequest.setAttConditions(input.conditions);
      }
      if (Object.keys(input.additionParams).length > 0 && typeof attRequest.setAdditionParams === "function") {
        attRequest.setAdditionParams(JSON.stringify(input.additionParams));
      }
      const timeout = Math.max(5_000, Math.min(input.timeoutMs, 120_000));
      const raw = await sdk.startAttestation(attRequest, { timeout });
      const attestation = normalizeSdkAttestation(raw, input);
      if (typeof sdk.verifyAttestation === "function" && !sdk.verifyAttestation(attestation)) {
        throw new Error("Primus SDK could not verify the returned attestation");
      }
      return attestation;
    };

    const task = this.realQueue.then(run, run);
    this.realQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async ensureSdk(appId: string, appSecret: string): Promise<NonNullable<PrimusService["sdk"]>> {
    if (this.sdk) return this.sdk;
    if (!this.sdkInit) {
      this.sdkInit = (async () => {
        const requireFromRoot = createRequire(path.join(process.cwd(), "package.json"));
        const sdkModule = requireFromRoot("@primuslabs/zktls-core-sdk") as {
          PrimusCoreTLS?: new () => NonNullable<PrimusService["sdk"]>;
        };
        if (typeof sdkModule?.PrimusCoreTLS !== "function") {
          throw new Error("The @primuslabs/zktls-core-sdk package is not installed");
        }
        const instance = new sdkModule.PrimusCoreTLS();
        await instance.init(appId, appSecret, this.algoMode);
        this.sdk = instance;
        return instance;
      })();
      this.sdkInit.catch(() => {
        this.sdkInit = null;
      });
    }
    return this.sdkInit;
  }

  private noteNetworkFailure(error: unknown): void {
    const reason = describeError(error);
    this.blockedReason = `Primus Network: ${reason}`;
    this.blockedUntil = isCredentialFailure(error) ? Number.POSITIVE_INFINITY : this.now() + TRANSIENT_BLOCK_MS;
  }

  async attest(rawInput: AttestInput): Promise<AttestOutcome> {
    const input = normalizeInput(rawInput);
    let fallbackReason: string | null = null;

    let skipReason: string | null = null;
    if (!this.networkConfigured) {
      skipReason = "PRIMUS_APP_ID and PRIMUS_APP_SECRET are not configured.";
    } else if (isLoopbackUrl(input.request.url)) {
      skipReason = "Loopback URLs can only be fetched by the local attestor.";
    } else if (this.blockedUntil > this.now() && this.blockedReason) {
      skipReason = this.blockedReason;
    }

    if (skipReason === null) {
      try {
        const attestation = await this.generateWithSdk(input);
        const verification = this.verify(attestation);
        if (!verification.valid) {
          const detail = verification.problems.join("; ") || "verification failed";
          throw new Error(`returned an attestation that failed verification: ${detail}`);
        }
        return {
          attestation,
          verification,
          mode: "primus-network",
          modeLabel: PRIMUS_NETWORK_LABEL,
          attestorAddress: verification.signer ?? PRIMUS_PADO_ADDRESS,
          fallbackReason: null,
        };
      } catch (error) {
        this.noteNetworkFailure(error);
        if (this.strict) {
          throw new AttestorError(
            `Primus Network attestation failed: ${describeError(error)}`,
            "primus_network_failed",
          );
        }
        fallbackReason = this.blockedReason ?? `Primus Network: ${describeError(error)}`;
      }
    } else {
      if (!this.networkConfigured && this.strict) {
        throw new AttestorError(
          "Primus Network attestation requires PRIMUS_APP_ID and PRIMUS_APP_SECRET (strict mode).",
          "primus_not_configured",
        );
      }
      if (this.networkConfigured && this.strict) {
        throw new AttestorError(`Primus Network attestation unavailable: ${skipReason}`, "primus_network_failed");
      }
      fallbackReason = skipReason;
    }

    const attestation = await this.local.attest({ ...input, timeoutMs: Math.min(input.timeoutMs, LOCAL_FETCH_TIMEOUT_MS) });
    const verification = this.verify(attestation);
    if (!verification.valid) {
      throw new AttestorError(
        `Local attestor produced an invalid attestation: ${verification.problems.join("; ")}`,
        "internal_error",
      );
    }
    return {
      attestation,
      verification,
      mode: "local",
      modeLabel: LOCAL_ATTESTOR_LABEL,
      attestorAddress: this.local.address,
      fallbackReason,
    };
  }
}

/** Build a service from PRIMUS_* environment variables (see README for the list). */
export function createPrimusServiceFromEnv(
  scope: string,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<PrimusServiceOptions> = {},
): PrimusService {
  const timeout = Number.parseInt(env.PRIMUS_TIMEOUT_MS ?? "", 10);
  const algoMode: AlgoMode =
    env.PRIMUS_ALGO_MODE === "auto" || env.PRIMUS_ALGO_MODE === "native" ? env.PRIMUS_ALGO_MODE : "wasm";
  const attMode: AttModeType =
    env.PRIMUS_ATT_MODE === "mpctls" || env.PRIMUS_ATT_MODE === "proxytls" ? env.PRIMUS_ATT_MODE : "proxytls";
  return new PrimusService({
    scope,
    appId: env.PRIMUS_APP_ID?.trim() || undefined,
    appSecret: env.PRIMUS_APP_SECRET?.trim() || undefined,
    localPrivateKey: env.PRIMUS_LOCAL_PRIVATE_KEY?.trim() || undefined,
    strict: env.PRIMUS_STRICT === "1" || env.PRIMUS_STRICT?.toLowerCase() === "true",
    algoMode,
    attMode,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
    ...overrides,
  });
}
