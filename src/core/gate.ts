import { performance } from "node:perf_hooks";
import { explorerAccount, explorerContract, explorerTransaction, KEY_REGISTRY } from "../concordium/config.js";
import { accountAddress, agentIdentifier, externalReferenceSchema } from "../concordium/registry.js";
import type { AgentRecord, ConcordiumRegistry } from "../concordium/registry.js";
import { ReplayError } from "../audit/store.js";
import type { Claim } from "../audit/store.js";
import { validateRequestSignature } from "./auth.js";
import { hashJson, sameKey } from "./crypto.js";
import { paymentCheck, replayCheck, settlePayment } from "./payment.js";
import type { SettlementDependencies, SettlementResult } from "./payment.js";
import type { Check, CheckId, ProviderIdentity, TrustPolicy, TrustRequest, Verdict } from "./types.js";

export type RegistryReads = Pick<ConcordiumRegistry, "resolve" | "isActive" | "verifyAgentCard" | "checkBadge" | "ownerOfKey" | "getAgentWallet">;

export interface TrustProviders extends SettlementDependencies {
  registry: RegistryReads;
}

function result(id: CheckId, status: Check["status"], code: string, detail: string, evidence?: Check["evidence"]): Check {
  return { id, status, code, detail, evidence };
}

const pass = (id: CheckId, code: string, detail: string, evidence?: Check["evidence"]) => result(id, "PASS", code, detail, evidence);
const fail = (id: CheckId, code: string, detail: string, evidence?: Check["evidence"]) => result(id, "FAIL", code, detail, evidence);
const skip = (id: CheckId) => result(id, "SKIPPED", "DEPENDENCY_FAILED", "Requires verified registry evidence from an earlier check.");

export function cis8Reference(agent: AgentRecord) {
  const reference = externalReferenceSchema.safeParse(agent.external_reference);
  if (reference.success && reference.data.contract_address.index === KEY_REGISTRY.index &&
      reference.data.contract_address.subindex === KEY_REGISTRY.subindex) return reference.data.key;
  return null;
}

async function checkStatus(agent: AgentRecord, registry: RegistryReads) {
  try {
    const current = await registry.isActive(agent.token_id);
    if (agent.status === "Revoked" || current.status === "Revoked") return fail("status", "AGENT_REVOKED", "The registry marks this agent as revoked.");
    if (!current.exists || !current.active || current.status !== "Active" || agent.status !== "Active") {
      return fail("status", "AGENT_INACTIVE", "The registry could not confirm active status.");
    }
    return pass("status", "AGENT_ACTIVE", "The token is active on Concordium Testnet.", { status: agent.status });
  } catch {
    return fail("status", "STATUS_UNAVAILABLE", "The active-status lookup failed.");
  }
}

export async function checkCard(agent: AgentRecord, policy: Pick<TrustPolicy, "strictCard" | "requiresBadge">,
  registry: RegistryReads): Promise<{ check: Check; hash: string | null }> {
  const bad = (code: string, detail: string, hash: string | null = null) => ({
    check: fail("card", code, detail, hash ? { fetchedSha256: hash, onChainSha256: agent.metadata_hash_hex } : undefined), hash,
  });
  if (!policy.strictCard && !policy.requiresBadge) {
    return { check: result("card", "SKIPPED", "CARD_POLICY_OPTIONAL", "This policy permits a request without an Agent Card."), hash: null };
  }
  if (!agent.agent_uri || !agent.metadata_hash_hex) return bad("CARD_ANCHOR_MISSING", "The registry has no pinned Agent Card URI and SHA-256.");
  try {
    const card = await registry.verifyAgentCard(agent.token_id);
    if (card.token_id !== agent.token_id || card.on_chain_hash_hex !== agent.metadata_hash_hex || card.on_chain_uri !== agent.agent_uri) {
      return bad("CARD_ANCHOR_CHANGED", "The card verification and registry lookup returned different anchors.");
    }
    const hash = card.fetched?.sha256_hex ?? null;
    if (card.fetched?.http_status !== 200 || !hash) return bad("CARD_UNREACHABLE", "The hosted verifier could not fetch the Agent Card with HTTP 200.", hash);
    if (card.match !== true || hash !== agent.metadata_hash_hex) return bad("CARD_HASH_MISMATCH", "The fetched bytes have a different SHA-256 from the on-chain anchor.", hash);
    if (policy.requiresBadge) {
      const badge = await registry.checkBadge(agent.token_address);
      if (!badge.badge_valid || badge.token_address !== agent.token_address || badge.token_id !== agent.token_id ||
          badge.on_chain.owner_account !== agent.owner_account || badge.on_chain.status !== "Active" ||
          badge.on_chain.agent_uri !== agent.agent_uri || badge.on_chain.metadata_hash_hex !== agent.metadata_hash_hex ||
          badge.card_sha256 !== hash) return bad("BADGE_INVALID", "Concordium did not confirm a matching Verified by Concordium badge.", hash);
    }
    return { hash, check: pass("card", "CARD_VERIFIED", "The fetched Agent Card matches the on-chain SHA-256 anchor.", {
      fetchedSha256: hash, badgeVerified: policy.requiresBadge,
    }) };
  } catch {
    return bad("CARD_VERIFICATION_UNAVAILABLE", "Concordium’s card or badge verifier is unavailable.");
  }
}

async function checkKey(agent: AgentRecord, request: TrustRequest, policy: TrustPolicy, dependencies: TrustProviders) {
  const reference = cis8Reference(agent);
  if (!request.auth) {
    if (request.mode === "inspection" && reference) {
      try {
        const owner = await dependencies.registry.ownerOfKey(reference);
        if (owner !== agent.owner_account) return fail("key", "CIS8_OWNER_MISMATCH", "The linked key is unbound or belongs to a different account.");
        return result("key", "PENDING", "CALLER_SIGNATURE_REQUIRED", "The linked key matches the owner account. Sign a request to prove control.", { linkedKeyOwner: owner });
      } catch {
        return fail("key", "CIS8_LOOKUP_UNAVAILABLE", "The live key ownership lookup failed.");
      }
    }
    return result("key", "PENDING", "CALLER_SIGNATURE_REQUIRED", "A signed request is required to verify control of a CIS-8 key.");
  }
  if (!validateRequestSignature(request, dependencies.now())) {
    return fail("key", "CALLER_SIGNATURE_INVALID", "The signature, expiry or signed request scope did not verify.");
  }
  if (policy.requiresExternalReference && (!reference || !sameKey(reference, request.auth.key))) {
    return fail("key", "CIS8_REFERENCE_MISMATCH", "The signing key differs from the registry’s CIS-8 reference.");
  }
  try {
    const owner = await dependencies.registry.ownerOfKey(request.auth.key);
    if (owner !== agent.owner_account) return fail("key", "CIS8_OWNER_MISMATCH", "CIS-8 does not bind the signing key to the exact CIS-8004 owner.");
    return pass("key", "CIS8_KEY_VERIFIED", "The request signature and CIS-8 binding verify for the current owner.", { keyType: request.auth.key.key_type, owner });
  } catch {
    return fail("key", "CIS8_LOOKUP_UNAVAILABLE", "The live key ownership lookup failed.");
  }
}

async function checkHygiene(agent: AgentRecord, policy: Pick<TrustPolicy, "requiresWallet" | "requiresExternalReference">, registry: RegistryReads) {
  const reference = cis8Reference(agent);
  const evidence = { hasExternalBinding: reference !== null, wallet: agent.agent_wallet };
  if (policy.requiresWallet) {
    try {
      const { agent_wallet: wallet } = await registry.getAgentWallet(agent.token_id);
      if (wallet === null || agent.agent_wallet === null) {
        return fail("hygiene", "AGENT_WALLET_CLEARED", "Payment routing is absent or was cleared after transfer or revocation.", evidence);
      }
      if (wallet !== agent.agent_wallet || !accountAddress.safeParse(wallet).success) {
        return fail("hygiene", "AGENT_WALLET_INVALID", "The current registry reads disagree or the payment route is invalid.", evidence);
      }
    } catch {
      return fail("hygiene", "AGENT_WALLET_UNAVAILABLE", "The current payment wallet could not be read.");
    }
  }
  if (policy.requiresExternalReference && !reference) {
    return fail("hygiene", "EXTERNAL_REFERENCE_MISSING", "The required CIS-8 reference is missing or points to another contract.", evidence);
  }
  return pass("hygiene", "ROUTING_CURRENT", "The registry still has the wallet and binding fields required by this policy.", evidence);
}

function sameRegistryState(a: AgentRecord, b: AgentRecord | null) {
  return b?.status === "Active" && a.token_address === b.token_address && a.owner_account === b.owner_account &&
    a.agent_wallet === b.agent_wallet && a.agent_uri === b.agent_uri && a.metadata_hash_hex === b.metadata_hash_hex &&
    hashJson(a.external_reference) === hashJson(b.external_reference);
}
function negativeReasons(checks: Check[]) {
  return checks.filter(({ status }) => status === "FAIL" || status === "PENDING").map(({ code }) => code);
}

export async function evaluateTrustGate(request: TrustRequest, policy: TrustPolicy, providers: TrustProviders): Promise<Verdict> {
  const started = performance.now();
  let agent: AgentRecord | null = null;
  let provider: ProviderIdentity | undefined;
  let cardHash: string | null = null;
  let resolution: Check;
  try {
    const id = agentIdentifier.safeParse(request.agent);
    if (!id.success) {
      resolution = fail("registry", "AGENT_ID_REQUIRED", "Supply a Testnet token ID or canonical token address.");
    } else {
      agent = await providers.registry.resolve(id.data);
      resolution = agent
        ? pass("registry", "AGENT_FOUND", "Resolved directly against CIS-8004 on Testnet.", { tokenId: agent.token_id, tokenAddress: agent.token_address })
        : fail("registry", "AGENT_NOT_FOUND", "No token resolved in the official Testnet registry.");
    }
  } catch {
    resolution = fail("registry", "REGISTRY_UNAVAILABLE", "The registry did not return a verifiable Testnet record.");
  }

  let checks: Check[] = [resolution];
  if (!agent) {
    checks.push(skip("status"), skip("card"), skip("key"), skip("hygiene"));
  } else {
    const subject = agent;
    const active = await checkStatus(subject, providers.registry);
    const evaluateInactive = request.mode === "inspection";
    const [card, key, hygiene] = await Promise.all([
      active.status === "PASS" ? checkCard(subject, policy, providers.registry) : { check: skip("card"), hash: null },
      active.status === "PASS" || evaluateInactive ? checkKey(subject, request, policy, providers) : skip("key"),
      active.status === "PASS" || evaluateInactive ? checkHygiene(subject, policy, providers.registry) : skip("hygiene"),
    ]);
    cardHash = card.hash;
    checks.push(active, card.check, key, hygiene);
  }

  let settlement: SettlementResult = { check: skip("settlement") };
  const callerReady = agent !== null && negativeReasons(checks).length === 0;
  let requestClaim: Claim | undefined;
  if (agent && callerReady && request.auth) {
    requestClaim = { kind: "request", id: hashJson([agent.token_address, request.auth.nonce]) };
    try {
      if (providers.store.claimUsed(requestClaim)) checks[3] = fail("key", "CALLER_NONCE_REPLAY", "This request signature nonce has already been used.");
    } catch {
      checks[3] = fail("key", "CALLER_NONCE_STATE_UNAVAILABLE", "The request nonce could not be checked.");
    }
  }
  if (agent && negativeReasons(checks).length === 0 && policy.requiresProvider) {
    try {
      provider = (await request.provider?.()) ?? undefined;
    } catch {
      provider = undefined;
    }
  }
  if (request.mode === "inspection" && agent) {
    settlement.check = paymentCheck("PENDING", "PAYMENT_PROOF_REQUIRED", "A live challenge and signed CCD receipt are required to test settlement.");
  } else if (agent && negativeReasons(checks).length === 0) {
    if (policy.requiresProvider && !provider) {
      settlement.check = paymentCheck("FAIL", "PROVIDER_BADGE_UNAVAILABLE", "The service badge and CIS-8 signer did not verify.");
    } else if (provider && policy.payment) {
      try {
        settlement = await settlePayment(request, policy.payment, agent, provider, providers);
        if (settlement.check.status === "PASS" && request.payment && request.mode === "testnet") {
          const [currentCaller, currentProvider] = await Promise.all([
            providers.registry.resolve(agent.token_address), providers.registry.resolve(provider.agent.token_address),
          ]);
          if (!sameRegistryState(agent, currentCaller) || !sameRegistryState(provider.agent, currentProvider)) {
            settlement = { ...settlement, check: paymentCheck("FAIL", "REGISTRY_STATE_CHANGED", "One of the registry records changed during settlement.") };
          }
        }
      } catch {
        settlement.check = paymentCheck("FAIL", "PAYMENT_STATE_UNAVAILABLE", "The payment state could not be verified.");
      }
    } else if (policy.payment) {
      settlement.check = paymentCheck("FAIL", "PROVIDER_BADGE_UNAVAILABLE", "The payment policy requires a verified service.");
    } else {
      settlement.check = paymentCheck("PASS", "PAYMENT_NOT_REQUIRED", "The service badge verified. This request carries no charge.");
    }
  }
  checks.push(settlement.check);
  if ((settlement.challenge || negativeReasons(checks).length === 0) && request.auth &&
      request.auth.expiresAt <= providers.now()) {
    checks[3] = fail("key", "CALLER_SIGNATURE_EXPIRED", "The request signature expired before the decision committed.");
    settlement.challenge = undefined;
  }

  const txHash = settlement.verifiedHash ?? null;
  const links = {
    registry: explorerContract(),
    keys: explorerContract(KEY_REGISTRY),
    owner: agent ? explorerAccount(agent.owner_account) : undefined,
    transaction: txHash ? explorerTransaction(txHash) : undefined,
  };
  let decision = negativeReasons(checks).length === 0 ? "ALLOW" as const : "DENY" as const;
  let challenge = settlement.challenge;
  let audit: Verdict["audit"] = null;
  const persist = (claims: Claim[] = []) => providers.store.record({
    timestamp: new Date(providers.now()).toISOString(),
    mode: request.mode, request_method: request.method, request_path: request.path,
    decision, reason_codes: negativeReasons(checks), token_address: agent?.token_address ?? null,
    owner_account: agent?.owner_account ?? null,
    agent_card_sha256: cardHash, cis8_key_bound: checks[3]?.code === "CIS8_KEY_VERIFIED",
    x402_tx_hash: txHash, ccdscan_url: links.transaction ?? links.owner ?? null, policy_version: policy.version,
  }, claims, challenge);
  try {
    let entry;
    try {
      const claims = decision === "ALLOW" ? (settlement.claims ?? []) : [];
      entry = persist(requestClaim && (decision === "ALLOW" || challenge) ? [requestClaim, ...claims] : claims);
    } catch (error) {
      if (!(error instanceof ReplayError)) throw error;
      decision = "DENY";
      challenge = undefined;
      if (error.kind === "request") checks[3] = fail("key", "CALLER_NONCE_REPLAY", "This request signature nonce has already been used.");
      else checks[5] = replayCheck(error.kind);
      entry = persist();
    }
    audit = { sequence: entry.sequence, entryHash: entry.entryHash };
    checks.push(pass("audit", "AUDIT_APPENDED", "Decision and replay state committed to the SHA-256 ledger.", { sequence: entry.sequence, entryHash: entry.entryHash }));
  } catch {
    decision = "DENY";
    challenge = undefined;
    checks = [...checks, fail("audit", "AUDIT_UNAVAILABLE", "The gateway could not commit a verified audit record.")];
  }

  return {
    decision, mode: request.mode, reasons: negativeReasons(checks), checks, agent, provider, links,
    latencyMs: Math.round((performance.now() - started) * 10) / 10, policyVersion: policy.version, challenge, audit,
  };
}

export async function verifyProvider(identifier: string, key: ProviderIdentity["key"], registry: RegistryReads):
  Promise<ProviderIdentity | null> {
  const agent = await registry.resolve(identifier);
  if (!agent) return null;
  const reference = cis8Reference(agent);
  if (!reference || !sameKey(reference, key)) return null;
  const [status, card, hygiene, owner] = await Promise.all([
    checkStatus(agent, registry), checkCard(agent, { strictCard: true, requiresBadge: true }, registry),
    checkHygiene(agent, { requiresWallet: true, requiresExternalReference: true }, registry), registry.ownerOfKey(key),
  ]);
  if ([status, card.check, hygiene].some((check) => check.status !== "PASS") || owner !== agent.owner_account) return null;
  return { agent, key };
}
