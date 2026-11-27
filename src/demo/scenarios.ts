import { readFileSync } from "node:fs";
import { ConcordiumHdWallet } from "@concordium/web-sdk";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Runtime } from "../server/runtime.js";
import { agentAuth, paymentProof } from "../core/types.js";
import type { PaymentProof, Verdict } from "../core/types.js";
import { responseMessage, signRequest } from "../core/auth.js";
import { newNonce, sha256, signEd25519, verifyExternalSignature } from "../core/crypto.js";
import { keyFromSeed } from "../concordium/registration.js";
import { hex32 } from "../concordium/registry.js";
import { explorerTransaction } from "../concordium/config.js";
import { paymentMemo } from "../concordium/node.js";
import { voucherMessage } from "../core/payment.js";
import { pack, unpack } from "../server/codec.js";

export const scenarioNames = ["verified", "revoked", "tampered", "transfer", "forged", "replay"] as const;
export type ScenarioId = typeof scenarioNames[number];
export const scenarioLabels: Record<ScenarioId, string> = {
  verified: "Verified agent + payment", revoked: "Revoked agent",
  tampered: "Tampered Agent Card", transfer: "Post-transfer wallet cleared",
  forged: "Forged cross-chain signature", replay: "Replayed payment receipt",
};

export const attestationSchema = z.object({ token: z.string(), signatureHex: z.string() });
const pricePath = "/api/agent/premium-intel";
const quotePath = "/api/agent/quote";
const content = JSON.stringify({ report: "registry-integrity" });

function readSeed(name: string) {
  return hex32.parse(readFileSync(`keys/${name}-external.hex`, "utf8").trim());
}

export function createScenarios(runtime: Runtime, server: FastifyInstance) {
  let last: PaymentProof | undefined;
  let paying = false;

  async function call(path: string, token: string, options: { forged?: boolean; payment?: PaymentProof } = {}) {
    const seed = readSeed("caller");
    const key = keyFromSeed(seed, "ethereum");
    const auth = agentAuth.parse(signRequest({
      audience: runtime.origin, method: "POST", path, bodySha256: sha256(content), payment: options.payment,
    }, token, key, options.forged ? newNonce() : seed));
    const response = await server.inject({
      method: "POST", url: path, payload: content, headers: {
        "content-type": "application/json", "x-verigate-auth": pack(auth),
        ...(options.payment && { "x-payment": pack(options.payment) }),
      },
    });
    const body = response.json<{ verdict?: Verdict }>();
    if (!body.verdict) throw new Error("The protected gateway did not return a verdict");
    if (response.statusCode === 200 || response.statusCode === 402) {
      const signed = response.headers["x-verigate-attestation"];
      const providerToken = runtime.evidence.provider?.tokenAddress;
      if (typeof signed !== "string" || !providerToken) throw new Error("The service response has no mutual badge attestation");
      const attestation = unpack(signed, attestationSchema);
      if (attestation.token !== providerToken) throw new Error("The response signer differs from the expected service");
      const provider = await runtime.provider();
      if (!provider || !verifyExternalSignature(provider.key, responseMessage({
        providerToken, audience: runtime.origin, nonce: auth.nonce, path, status: response.statusCode, bodySha256: sha256(response.body),
      }), attestation.signatureHex)) throw new Error("The service response signature did not verify");
    }
    return { verdict: body.verdict, status: response.statusCode };
  }

  async function pay(sponsored: boolean) {
    if (paying) throw new Error("A live Testnet settlement is already running");
    const lease = runtime.store.acquireLease("testnet-demo-payer", 180_000);
    if (!lease) throw new Error("Another VeriGate process is running a live Testnet settlement");
    paying = true;
    try {
      const caller = runtime.evidence.caller;
      const service = runtime.evidence.provider;
      if (!caller || !service) throw new Error("Run Testnet registration to provision both agents");
      const r = await call(pricePath, caller.tokenAddress);
      const challenge = r.verdict.challenge;
      if (r.status !== 402 || !challenge) throw new Error("The gateway refused a challenge: " + r.verdict.reasons.join(", "));
      if (challenge.amount !== runtime.amount || challenge.payer !== caller.address) throw new Error("Unexpected Testnet charge");
      const wallet = ConcordiumHdWallet.fromHex(readFileSync("keys/testnet-seed.hex", "utf8").trim(), "Testnet");
      const payerSigningKey = wallet.getAccountSigningKey(0, 0, 1).toString("hex");
      const args = [caller.address, challenge.payTo, challenge.amount, payerSigningKey, paymentMemo(challenge.nonce)] as const;
      if (sponsored && (!challenge.sponsored || runtime.dependencies.relayer?.account !== service.address)) {
        throw new Error("The local Testnet sponsor is not available");
      }
      const transaction = sponsored ? await runtime.node.sponsoredTransfer(...args, {
        account: service.address, signingKey: wallet.getAccountSigningKey(0, 0, 0).toString("hex"),
      }) : await runtime.node.transfer(...args);
      let proof: PaymentProof;
      if (sponsored) {
        const voucherId = newNonce();
        proof = paymentProof.parse({
          kind: "sponsored-voucher", nonce: challenge.nonce, txHash: transaction.hash, voucherId,
          signatureHex: signEd25519(voucherMessage(challenge, transaction.hash, voucherId), readSeed("provider")),
        });
      } else {
        proof = { kind: "transaction", nonce: challenge.nonce, txHash: transaction.hash };
      }
      const settled = await call(pricePath, caller.tokenAddress, { payment: proof });
      if (settled.verdict.decision !== "ALLOW" || settled.status !== 200) {
        throw new Error(`Finalized transfer ${explorerTransaction(transaction.hash)} was denied: ${settled.verdict.reasons.join(", ")}`);
      }
      last = proof;
      return { ...settled, proof, challenge, attested: true };
    } finally {
      paying = false;
      runtime.store.releaseLease("testnet-demo-payer", lease);
    }
  }

  async function run(id: ScenarioId, sponsored = false) {
    if (!runtime.sandbox) throw new Error("Enable the local Testnet demo and provision disposable keys");
    const caller = runtime.evidence.caller;
    const probe = id === "revoked" || id === "tampered" || id === "transfer" ? runtime.evidence[id] : caller;
    if (!caller || !probe) throw new Error("The scenario does not have a registered Testnet agent");
    if (id === "verified") return pay(sponsored);
    if (id === "replay") {
      const proof = last ?? (await pay(sponsored)).proof;
      return { ...await call(pricePath, caller.tokenAddress, { payment: proof }), proof };
    }
    const result = await call(pricePath, probe.tokenAddress, { forged: id === "forged" });
    return { ...result, proof: undefined, attested: false };
  }

  return {
    run,
    quote: async () => {
      if (!runtime.sandbox || !runtime.evidence.caller) throw new Error("Local Testnet caller is not configured");
      return call(quotePath, runtime.evidence.caller.tokenAddress);
    },
  };
}
