import { AccountAddress } from "@concordium/web-sdk";
import type { Claim, GateStore } from "../audit/store.js";
import { TESTNET_CAIP, explorerTransaction } from "../concordium/config.js";
import { paymentMemo, paymentMemoHex } from "../concordium/node.js";
import type { FinalTransfer } from "../concordium/node.js";
import type { AgentRecord } from "../concordium/registry.js";
import { canonicalJson, newNonce, verifyExternalSignature } from "./crypto.js";
import type { Challenge, Check, PaymentProof, ProviderIdentity, TrustPolicy, TrustRequest } from "./types.js";

export interface SponsoredRelayer {
  account: string;
  publicKeyHex: string;
}

export interface SettlementDependencies {
  store: GateStore;
  finalizedTransfer(hash: string): Promise<FinalTransfer | null>;
  relayer?: SponsoredRelayer;
  now(): number;
}

export interface SettlementResult {
  check: Check;
  claims?: Claim[];
  challenge?: Challenge;
  verifiedHash?: string;
}

export const paymentCheck = (status: Check["status"], code: string, detail: string, evidence?: Check["evidence"]): Check =>
  ({ id: "settlement", status, code, detail, evidence });

export function voucherMessage(challenge: Challenge, txHash: string, voucherId: string) {
  return Buffer.from(canonicalJson({ purpose: "verigate/sponsored-voucher/v1", network: TESTNET_CAIP, challenge, txHash, voucherId }));
}

export function paymentRequirements(challenge: Challenge) {
  return {
    x402Version: 2,
    resource: { url: challenge.resource, description: "VeriGate Premium Intel", mimeType: "application/json" },
    accepts: [{
      scheme: "exact",
      network: TESTNET_CAIP,
      asset: "CCD",
      amount: challenge.amount,
      payTo: challenge.payTo,
      maxTimeoutSeconds: challenge.ttlSeconds,
      extra: {
        amountUnit: "microCCD", nonce: challenge.nonce, expiresAt: new Date(challenge.expiresAt).toISOString(),
        memo: paymentMemo(challenge.nonce), memoHex: paymentMemoHex(challenge.nonce),
        payer: challenge.payer, providerToken: challenge.providerToken, sponsoredFeeRelayer: challenge.sponsored,
      },
    }],
  };
}

function singleUseClaims(proof: PaymentProof): Claim[] {
  const claims: Claim[] = [
    { kind: "transaction", id: proof.txHash },
    { kind: "payment-nonce", id: proof.nonce },
  ];
  if (proof.kind === "sponsored-voucher") claims.push({ kind: "voucher", id: proof.voucherId });
  return claims;
}

export function replayCheck(kind: Claim["kind"]) {
  const labels = {
    transaction: ["PAYMENT_TX_REPLAY", "This finalized transaction has already settled a request."],
    "payment-nonce": ["PAYMENT_NONCE_REPLAY", "This payment challenge has already been consumed."],
    voucher: ["PAYMENT_VOUCHER_REPLAY", "This sponsor voucher has already been used."],
    request: ["CALLER_NONCE_REPLAY", "This request signature nonce has already been used."],
  } as const;
  const [code, detail] = labels[kind];
  return paymentCheck("FAIL", code, detail);
}

export async function settlePayment(request: TrustRequest, policy: NonNullable<TrustPolicy["payment"]>,
  caller: AgentRecord, provider: ProviderIdentity, dependencies: SettlementDependencies): Promise<SettlementResult> {
  const deny = (code: string, detail: string) => ({ check: paymentCheck("FAIL", code, detail) });
  const payTo = provider.agent.agent_wallet;
  if (!payTo) return deny("PROVIDER_WALLET_CLEARED", "The service has no current payment wallet.");
  const payer = caller.owner_account;
  const payerAccount = AccountAddress.fromBase58(payer);
  const recipientAccount = AccountAddress.fromBase58(payTo);
  if (AccountAddress.isAlias(payerAccount, recipientAccount)) {
    return deny("PAYMENT_SELF_TRANSFER", "Payer and service wallet resolve to the same Concordium account.");
  }
  if (request.invalidPayment) return deny("PAYMENT_FORMAT_INVALID", "The payment header is malformed.");
  const resource = request.audience + request.path;
  const { payment } = request;
  if (!payment) {
    const now = dependencies.now();
    const challenge: Challenge = {
      nonce: newNonce(), callerToken: caller.token_address, payer, providerToken: provider.agent.token_address,
      providerOwner: provider.agent.owner_account, payTo, amount: policy.amount, route: request.path, resource,
      bodySha256: request.bodySha256, issuedAt: now, expiresAt: now + policy.ttlSeconds * 1_000,
      ttlSeconds: policy.ttlSeconds, sponsored: dependencies.relayer !== undefined,
    };
    return {
      check: paymentCheck("PENDING", "PAYMENT_REQUIRED", "Send the exact Testnet CCD amount using the challenge memo.", { payTo, amountMicroCcd: policy.amount }),
      challenge,
    };
  }
  const claims = singleUseClaims(payment);
  for (const claim of claims) {
    if (dependencies.store.claimUsed(claim)) {
      return { check: replayCheck(claim.kind), verifiedHash: claim.kind === "transaction" ? payment.txHash : undefined };
    }
  }
  const challenge = dependencies.store.getChallenge(payment.nonce);
  if (!challenge) return deny("PAYMENT_CHALLENGE_UNKNOWN", "The payment challenge does not exist.");
  if (challenge.expiresAt <= dependencies.now()) return deny("PAYMENT_CHALLENGE_EXPIRED", "The payment challenge has expired.");
  if (challenge.callerToken !== caller.token_address || challenge.payer !== payer ||
      challenge.providerToken !== provider.agent.token_address || challenge.providerOwner !== provider.agent.owner_account ||
      challenge.payTo !== payTo || challenge.route !== request.path || challenge.resource !== resource ||
      challenge.bodySha256 !== request.bodySha256 || challenge.amount !== policy.amount) {
    return deny("PAYMENT_SCOPE_MISMATCH", "The challenge belongs to different parties, request bytes or pricing.");
  }

  let sponsor: string | undefined;
  if (payment.kind === "sponsored-voucher") {
    const relayer = dependencies.relayer;
    if (!relayer || !challenge.sponsored || !verifyExternalSignature({
      namespace: "solana:mainnet", key_type: "ed25519", public_key_hex: relayer.publicKeyHex,
    }, voucherMessage(challenge, payment.txHash, payment.voucherId), payment.signatureHex)) {
      return deny("PAYMENT_VOUCHER_INVALID", "The required relayer signature did not verify.");
    }
    sponsor = relayer.account;
  }

  let tx: FinalTransfer | null;
  try {
    tx = await dependencies.finalizedTransfer(payment.txHash);
  } catch {
    return deny("PAYMENT_PROVIDER_UNAVAILABLE", "The Testnet gRPC node could not confirm settlement.");
  }
  if (!tx || tx.hash !== payment.txHash) return deny("PAYMENT_TX_NOT_FINAL", "This hash has no finalized native CCD transfer.");
  if (tx.sender !== payer) return deny("PAYMENT_SENDER_MISMATCH", "The verified owner account must send the payment.");
  if (tx.recipient !== payTo) return deny("PAYMENT_RECIPIENT_MISMATCH", "The transfer recipient differs from the on-chain service wallet.");
  if (tx.amountMicroCcd !== policy.amount) return deny("PAYMENT_AMOUNT_MISMATCH", "The transfer amount differs from the quoted microCCD amount.");
  if (tx.memoHex !== paymentMemoHex(payment.nonce)) return deny("PAYMENT_MEMO_MISMATCH", "The transfer memo does not contain the issued challenge.");
  if (sponsor && tx.feeSponsor !== sponsor) return deny("PAYMENT_SPONSOR_MISMATCH", "The finalized fee sponsor differs from the configured relayer.");
  if (tx.blockTimeMs < challenge.issuedAt || tx.blockTimeMs >= challenge.expiresAt || dependencies.now() >= challenge.expiresAt) {
    return deny("PAYMENT_OUTSIDE_WINDOW", "The finalized transfer and receipt must arrive inside the challenge window.");
  }
  return {
    check: paymentCheck("PASS", "PAYMENT_FINAL", "Testnet finalized the exact CCD transfer and challenge memo.", {
      sender: tx.sender, recipient: tx.recipient, amountMicroCcd: tx.amountMicroCcd, ccdscan: explorerTransaction(tx.hash),
      feeSponsor: tx.feeSponsor,
    }),
    verifiedHash: tx.hash,
    claims,
  };
}
