import { utils } from "ethers";
import type { AttestOutcome } from "./primus";

type PrimusAttestation = AttestOutcome["attestation"];

/** ABI for `@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol`. */
export const I_PRIMUS_ZKTLS_ABI = [
  "function verifyAttestation((address recipient,(string url,string header,string method,string body) request,(string keyName,string parseType,string parsePath)[] reponseResolve,string data,string attConditions,uint64 timestamp,string additionParams,(address attestorAddr,string url)[] attestors,bytes[] signatures) attestation) external view",
];

const primusInterface = new utils.Interface(I_PRIMUS_ZKTLS_ABI);

export interface OnchainCalldataPayload {
  contractName: string;
  contractSource: string;
  targetInterface: string;
  functionSignature: string;
  calldata: string;
  attestationTuple: {
    recipient: string;
    request: { url: string; header: string; method: string; body: string };
    reponseResolve: Array<{ keyName: string; parseType: string; parsePath: string }>;
    data: string;
    attConditions: string;
    timestamp: number;
    additionParams: string;
    attestors: Array<{ attestorAddr: string; url: string }>;
    signatures: string[];
  };
}

/** Encode a Primus attestation into EVM calldata for `IPrimusZKTLS.verifyAttestation`. */
export function buildOnchainCalldata(
  attestation: PrimusAttestation,
  contractName: string,
  contractSource: string,
): OnchainCalldataPayload {
  const tuple = {
    recipient: utils.getAddress(attestation.recipient),
    request: {
      url: attestation.request.url,
      header: attestation.request.header,
      method: attestation.request.method,
      body: attestation.request.body,
    },
    reponseResolve: attestation.reponseResolve.map((r) => ({
      keyName: r.keyName,
      parseType: r.parseType,
      parsePath: r.parsePath,
    })),
    data: attestation.data,
    attConditions: attestation.attConditions,
    timestamp: attestation.timestamp,
    additionParams: attestation.additionParams,
    attestors: (attestation.attestors ?? []).map((a) => ({
      attestorAddr: utils.getAddress(a.attestorAddr),
      url: a.url,
    })),
    signatures: attestation.signatures,
  };

  return {
    contractName,
    contractSource,
    targetInterface: "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol",
    functionSignature: "verifyAttestation(Attestation)",
    calldata: primusInterface.encodeFunctionData("verifyAttestation", [tuple]),
    attestationTuple: tuple,
  };
}
