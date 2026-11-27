import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { AGENT_REGISTRY, KEY_REGISTRY, REGISTRY_REST } from "../src/concordium/config.js";
import { ConcordiumTestnetNode } from "../src/concordium/node.js";
import { ConcordiumRegistry, externalReferenceSchema } from "../src/concordium/registry.js";
import { sha256 } from "../src/core/crypto.js";
import { readTestnetEvidence } from "../src/server/runtime.js";
import { publicCaller, publicProvider, REAL_TRANSFERS } from "./fixtures.js";

const registry = new ConcordiumRegistry();
const node = new ConcordiumTestnetNode();
const evidence = readTestnetEvidence();
afterAll(() => node.close());

describe("real Concordium Testnet", () => {
  it("resolves the pinned contracts, latest finalized block, and actual token IDs and addresses", async () => {
    const [contracts, status, list, capabilities] = await Promise.all([
      registry.contractInfo(), registry.networkStatus(), registry.listAgents(3), registry.capabilities(),
    ]);
    expect(contracts.cis8004_contract).toEqual(AGENT_REGISTRY);
    expect(contracts.cis8_contract).toEqual(KEY_REGISTRY);
    expect(status.latest_block_height).toBeGreaterThan(0);
    expect(status.latest_block_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(capabilities.available_tools).toContain("agent_by_token_address");
    expect(list.total).toBeGreaterThan(1500);
    expect(list.agents).toHaveLength(3);
    const indexed = list.agents[0]!;
    const agent = await registry.resolve(indexed.token_id);
    expect(agent).toBeTruthy();
    const [byAddress, active, wallet, history] = await Promise.all([
      registry.resolve(agent!.token_address), registry.isActive(agent!.token_id),
      registry.getAgentWallet(agent!.token_id), registry.agentHistory(agent!.token_id, 10),
    ]);
    expect(byAddress?.token_id).toBe(agent?.token_id);
    expect(active.status).toBe(agent?.status);
    expect(wallet.agent_wallet).toBe(agent?.agent_wallet);
    expect(history.events.some(({ tx_hash }) => tx_hash.length === 64)).toBe(true);
    expect(await registry.resolve("18446744073709551615")).toBeNull();
    expect(await registry.resolve("Mf22tDVkPKjbJDCFK4W73")).toBeNull();
  });

  it("confirms both minted badges and the cryptographic owner on the real contracts", async () => {
    for (const [role, filename] of [["provider", "agent-card.json"], ["caller", "testnet-caller.json"]] as const) {
      const item = evidence[role]!;
      expect(item).toBeDefined();
      const [agent, badge, rest] = await Promise.all([
        registry.resolve(item.tokenAddress), registry.checkBadge(item.tokenAddress), registry.verifyAgentCardRest(item.tokenAddress),
      ]);
      expect(agent?.owner_account).toBe(item.address);
      expect(badge.badge_valid).toBe(true);
      expect(rest.match).toBe(true);
      expect(rest.on_chain_hash_hex).toBe(sha256(readFileSync("public/.well-known/" + filename)));
      const key = externalReferenceSchema.parse(agent?.external_reference).key;
      expect(await registry.ownerOfKey(key)).toBe(agent?.owner_account);
    }
  });

  it("reads actual transfer hygiene, revocation and a mismatched Agent Card hash", async () => {
    const [transfer, revoked, tampered] = await Promise.all([
      registry.resolve(evidence.transfer!.tokenAddress), registry.resolve(evidence.revoked!.tokenAddress),
      registry.verifyAgentCard(evidence.tampered!.tokenId),
    ]);
    expect(transfer).toMatchObject({ owner_account: evidence.caller!.address, agent_wallet: null, external_reference: null });
    expect(revoked).toMatchObject({ status: "Revoked", external_reference: null });
    expect(tampered).toMatchObject({ fetched: { http_status: 200 }, match: false });
    expect(tampered.fetched?.sha256_hex).not.toBe(tampered.on_chain_hash_hex);
  });

  it("verifies real finalized sender, receiver and native CCD amount through gRPC", async () => {
    await node.assertTestnet();
    const [transfer, mint] = await Promise.all([
      node.finalizedTransfer(REAL_TRANSFERS.funding), node.finalizedTransfer(evidence.provider!.registrationTx),
    ]);
    expect(transfer).toMatchObject({
      hash: REAL_TRANSFERS.funding, sender: publicProvider, recipient: publicCaller, amountMicroCcd: "25000000", memoHex: null,
    });
    expect(mint).toBeNull();
    const endpoint = await fetch(REGISTRY_REST + "/healthz", { signal: AbortSignal.timeout(9_000) });
    expect(endpoint.status).toBe(200);
  });
});
