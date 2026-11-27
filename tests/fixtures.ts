import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { GateStore } from "../src/audit/store.js";
import { paymentMemoHex } from "../src/concordium/node.js";
import type { FinalTransfer } from "../src/concordium/node.js";
import { externalReference, keyFromSeed } from "../src/concordium/registration.js";
import type { AgentRecord } from "../src/concordium/registry.js";
import { signRequest } from "../src/core/auth.js";
import { newNonce, sha256 } from "../src/core/crypto.js";
import { evaluateTrustGate } from "../src/core/gate.js";
import type { TrustProviders } from "../src/core/gate.js";
import { premiumPolicy } from "../src/core/types.js";
import type { PaymentProof, TrustRequest } from "../src/core/types.js";

export const REAL_TRANSFERS = {
  funding: "14bc5cc9963a4f1b3d44cfab7c5a0ba58f647e0d17525037b51ccd31e0d8e83a",
  faucet: "294ffabe635dd2bdc7a1effae609007312030965dfe9df0e267af2eab6ffb1c9",
  peerRefill: "25f489a79eaeba9cbf5d680c8fd3772544fb6f4cd1db9c6154ab56fdcc4e98bd",
};

export const publicProvider = "4fePS5auHSSZePTfbGHjGTxNP11UPfApfsCtwcFCZGMh91s8AY";
export const publicCaller = "4gmegaD54z9fEzkMMhk8RnAWaPuPzcsjJTnvqqpbTwVYWPzidw";

export function fixture(scheme: "ed25519" | "ethereum" = "ed25519") {
  const directory = mkdtempSync(join(tmpdir(), "verigate-tests-"));
  const store = new GateStore(directory);
  const seed = newNonce();
  const key = keyFromSeed(seed, scheme);
  const issuerKey = keyFromSeed(newNonce(), "ed25519");
  const caller: AgentRecord = {
    network: "testnet", token_id: "1537", token_address: "JyP9TuXAGRyqrKYXqDpjM",
    owner_account: publicCaller, agent_wallet: publicCaller, status: "Active",
    agent_uri: "https://example.invalid/fixture-card.json", metadata_hash_hex: sha256("vitest Agent Card fixture"),
    external_reference: externalReference(key),
  };
  const service = {
    agent: { ...caller, token_id: "1536", token_address: "JyP9TtRgLQUv2CJoL2Wd8",
      owner_account: publicProvider, agent_wallet: publicProvider, external_reference: externalReference(issuerKey) },
    key: issuerKey,
  };
  const registry = {
    resolve: vi.fn(async (id: string): Promise<AgentRecord | null> => id === service.agent.token_address ? service.agent : caller),
    isActive: vi.fn(async () => ({ active: true, exists: true, status: "Active" as "Active" | "Revoked" })),
    verifyAgentCard: vi.fn(async () => ({
      network: "testnet" as const, token_id: caller.token_id, on_chain_uri: caller.agent_uri, on_chain_hash_hex: caller.metadata_hash_hex,
      fetched: { http_status: 200, sha256_hex: caller.metadata_hash_hex ?? undefined }, match: true,
    })),
    checkBadge: vi.fn(async () => ({
      network: "testnet" as const, token_address: caller.token_address, token_id: caller.token_id, badge_valid: true,
      card_sha256: caller.metadata_hash_hex,
      on_chain: { owner_account: caller.owner_account, status: caller.status, agent_uri: caller.agent_uri, metadata_hash_hex: caller.metadata_hash_hex },
    })),
    ownerOfKey: vi.fn(async (): Promise<string | null> => caller.owner_account),
    getAgentWallet: vi.fn(async () => ({ agent_wallet: caller.agent_wallet })),
  };
  const now = vi.fn(() => 1_795_750_000_000);
  const deps = { registry, store, now, finalizedTransfer: vi.fn(async (_hash: string): Promise<FinalTransfer | null> => null) } satisfies TrustProviders;
  const body = '{"query":"registry"}';
  const scope = { method: "POST", path: "/api/agent/premium-intel", audience: "http://127.0.0.1:4317", bodySha256: sha256(body) } as const;
  const request = (payment?: PaymentProof, wrongSeed?: string): TrustRequest => ({
    ...scope, agent: caller.token_address, mode: "testnet", provider: async () => service,
    auth: signRequest({ ...scope, payment }, caller.token_address, key, wrongSeed ?? seed, now()), payment,
  });
  const policy = premiumPolicy("250000");
  const testStore = { directory, store, cleanup: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
  return { ...testStore, caller, service, registry, now, deps, request, policy, body };
}
export type Fixture = ReturnType<typeof fixture>;

// The network adapter is replaced only in unit tests. Hashes here identify known public Testnet
// transactions, while the modeled receipts exercise properties deliberately varied by each test.
export async function prepare(f: Fixture, hash = REAL_TRANSFERS.funding) {
  const first = await evaluateTrustGate(f.request(), f.policy, f.deps);
  if (!first.challenge) throw new Error("Fixture challenge was not issued");
  const proof: PaymentProof = { kind: "transaction", txHash: hash, nonce: first.challenge.nonce };
  const model = {
    hash, sender: first.challenge.payer, recipient: first.challenge.payTo, amountMicroCcd: first.challenge.amount,
    blockTimeMs: f.now(), memoHex: paymentMemoHex(proof.nonce), blockHash: "test fixture", feeSponsor: null,
  };
  f.deps.finalizedTransfer.mockResolvedValue(model);
  return { proof, model, challenge: first.challenge };
}
