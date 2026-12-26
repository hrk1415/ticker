// ------------------------------------------------------- Primus zkTLS shapes
//
// Shared with `server/primus.ts`. Kept here so the type-checker can resolve
// the types imported by the server core from the client-side tsconfig.

export type PrimusMode = "primus-network" | "local";

export interface PrimusNetworkRequest {
  url: string;
  header: string;
  method: string;
  body: string;
}

export interface PrimusResponseResolve {
  keyName: string;
  parseType: string;
  parsePath: string;
}

export type PrimusSignerKind = "primus-network" | "local" | "unknown";

export interface PrimusChecks {
  structure: boolean;
  signature: boolean;
  trustedSigner: boolean;
  conditions: boolean;
}

export interface PrimusVerification {
  valid: boolean;
  signer: string | null;
  signerKind: PrimusSignerKind;
  checks: PrimusChecks;
  problems: string[];
}

/**
 * Primus zkTLS attestation in the shape produced by `@primuslabs/zktls-core-sdk`
 * (and expected by its Solidity verifier). `reponseResolve` keeps Primus's
 * original spelling because it is part of the signed data.
 */
export interface PrimusAttestation {
  recipient: string;
  request: PrimusNetworkRequest;
  reponseResolve: PrimusResponseResolve[];
  /** JSON string of the revealed response fields: { [keyName]: value }. */
  data: string;
  /** JSON string of conditions, grouped per request. */
  attConditions: string;
  /** Unix epoch milliseconds recorded by the attestor. */
  timestamp: number;
  additionParams: string;
  signatures: string[];
  requestid?: string;
  attestors?: Array<{ attestorAddr: string; url: string }>;
}

