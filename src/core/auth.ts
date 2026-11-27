import { canonicalJson, hashJson, newNonce, signEd25519, signEthereum, verifyExternalSignature } from "./crypto.js";
import type { ExternalKey } from "../concordium/registry.js";
import type { AgentAuth, TrustRequest } from "./types.js";
import { TESTNET_CAIP } from "../concordium/config.js";

type RequestScope = Pick<TrustRequest, "method" | "path" | "audience" | "bodySha256" | "payment">;
type UnsignedAuth = Omit<AgentAuth, "signatureHex">;

export function requestMessage(scope: RequestScope, auth: UnsignedAuth) {
  return Buffer.from(canonicalJson({
    purpose: "verigate/request/v1", network: TESTNET_CAIP, method: scope.method, path: scope.path,
    audience: scope.audience, bodySha256: scope.bodySha256, agent: auth.agent, key: auth.key,
    nonce: auth.nonce, expiresAt: auth.expiresAt, paymentSha256: scope.payment ? hashJson(scope.payment) : null,
  }));
}

export function signRequest(scope: RequestScope, agent: string, key: ExternalKey, seed: string, now = Date.now()): AgentAuth {
  const auth = { agent, key, nonce: newNonce(), expiresAt: now + 90_000 };
  return { ...auth, signatureHex: signForKey(key, requestMessage(scope, auth), seed) };
}

export function validateRequestSignature(request: TrustRequest, now: number) {
  const { auth } = request;
  return !!auth && auth.agent === request.agent && auth.expiresAt > now && auth.expiresAt <= now + 120_000 &&
    verifyExternalSignature(auth.key, requestMessage(request, auth), auth.signatureHex);
}

export function signForKey(key: ExternalKey, bytes: Uint8Array, seed: string) {
  return key.key_type === "ed25519" ? signEd25519(bytes, seed) : signEthereum(bytes, seed);
}

export function responseMessage(attestation: {
  providerToken: string; audience: string; nonce: string; path: string; status: number; bodySha256: string;
}) {
  return Buffer.from(canonicalJson({ purpose: "verigate/response/v1", network: TESTNET_CAIP, ...attestation }));
}
