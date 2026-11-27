import { z } from "zod";
import { SigningKey } from "ethers";
import { AGENT_REGISTRY, KEY_REGISTRY, TESTNET_GENESIS } from "./config.js";
import { ConcordiumRegistry, externalReferenceSchema, hex32, signReadySchema } from "./registry.js";
import type { AgentRecord, ExternalKey, SignReady } from "./registry.js";
import { ed25519PublicKey, sha256, signEd25519, signEthereum } from "../core/crypto.js";

const wireBytes = z.string().regex(/^(?:[a-f0-9]{2})+$/);
const canonicalBytes = z.object({
  network: z.literal("testnet"),
  bytes_hex: wireBytes,
  genesis_hash: z.literal(TESTNET_GENESIS),
  contract_address: z.object({ index: z.number(), subindex: z.number() }),
});

export function keyFromSeed(seed: string, scheme: "ed25519" | "ethereum"): ExternalKey {
  return scheme === "ed25519"
    ? { namespace: "solana:mainnet", key_type: "ed25519", public_key_hex: ed25519PublicKey(seed) }
    : { namespace: "eip155:11155111", key_type: "secp256k1-uncompressed",
      public_key_hex: SigningKey.computePublicKey("0x" + hex32.parse(seed), false).slice(2) };
}

export function externalReference(key: ExternalKey) {
  return externalReferenceSchema.parse({ kind: "Cis8", contract_address: KEY_REGISTRY, key });
}

export async function buildCis8(registry: ConcordiumRegistry, owner: string, key: ExternalKey, seed: string): Promise<SignReady> {
  const scheme = key.key_type === "ed25519" ? "solana-ed25519" : "ethereum-personal-sign";
  const canonical = await registry.build("build_cis8_canonical_bytes", {
    concordium_account: owner,
    external_namespace: key.namespace,
    external_key_namespace: key.namespace,
    external_key_type: key.key_type,
    external_public_key_hex: key.public_key_hex,
    proof_scheme: scheme,
  }, canonicalBytes);
  if (canonical.contract_address.index !== KEY_REGISTRY.index || canonical.contract_address.subindex !== KEY_REGISTRY.subindex) {
    throw new Error("Unexpected CIS-8 contract in canonical payload");
  }
  const bytes = Buffer.from(canonical.bytes_hex, "hex");
  const signature_hex = key.key_type === "ed25519" ? signEd25519(bytes, seed) : signEthereum(bytes, seed);
  const payload = await registry.build("build_cis8_register", {
    external_key: key, proof: { scheme, signature_hex }, sender: owner,
  }, signReadySchema);
  return validateUpdate(payload, owner, "registerExternalKey", KEY_REGISTRY);
}

export function validateUpdate(payload: SignReady, sender: string, entrypoint: string,
  contract: { index: number; subindex: number } = AGENT_REGISTRY) {
  if (payload.sender !== sender || payload.contract_address.index !== contract.index ||
      payload.contract_address.subindex !== contract.subindex || !payload.receive_name.endsWith("." + entrypoint)) {
    throw new Error("Registration builder returned unexpected transaction coordinates");
  }
  return payload;
}

export async function buildMint(registry: ConcordiumRegistry, owner: string, key?: ExternalKey,
  card?: { uri: string; hash: string }) {
  const payload = await registry.build("build_register", {
    sender: owner, external_reference: key ? externalReference(key) : null,
    agent_uri: card?.uri, metadata_hash_hex: card?.hash,
  }, signReadySchema);
  return validateUpdate(payload, owner, "register");
}

export async function buildPinCard(registry: ConcordiumRegistry, owner: string, id: string, uri: string, hash: string) {
  const payload = await registry.build("build_set_agent_uri", {
    token_id: id, agent_uri: uri, metadata_hash_hex: hash, sender: owner,
  }, signReadySchema);
  return validateUpdate(payload, owner, "setAgentURI");
}

export async function buildWalletUpdate(registry: ConcordiumRegistry, id: string, owner: string, wallet: string, walletKey: string) {
  const deadline_unix_ms = Date.now() + 12 * 60_000;
  const canonical = await registry.build("set_agent_wallet_canonical_bytes", {
    token_id: id, new_wallet: wallet, deadline_unix_ms,
  }, canonicalBytes.extend({ owner_account: z.string() }));
  if (canonical.contract_address.index !== AGENT_REGISTRY.index || canonical.contract_address.subindex !== AGENT_REGISTRY.subindex ||
      canonical.owner_account !== owner) throw new Error("Wallet payload does not match the current registry owner");
  const payload = await registry.build("build_set_agent_wallet", {
    token_id: id, new_wallet: wallet, deadline_unix_ms,
    signature_hex: signEd25519(Buffer.from(canonical.bytes_hex, "hex"), walletKey),
    sender: owner,
  }, signReadySchema);
  return validateUpdate(payload, owner, "setAgentWallet");
}

const skill = {
  id: "trust-gate",
  name: "Agent trust and settlement",
  description: "Verify Concordium badges and settle native CCD before accessing gated services.",
  tags: ["concordium", "identity", "x402"],
};

export function agentCardBase(name: string, origin: string) {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name,
    description: "Verifies agent identities, request signatures and CCD settlement on Concordium Testnet.",
    version: "1.0.0",
    url: origin + "/a2a/v1/message:send",
    supportedInterfaces: [{ url: origin + "/a2a/v1", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [skill],
    services: [{ name: "A2A", endpoint: origin + "/.well-known/agent-card.json", version: "1.0" }],
    supportedTrust: ["concordium-id-backed", "cis8-ownership-proof"],
    active: true,
  };
}

export async function registeredCard(registry: ConcordiumRegistry, name: string, agent: AgentRecord, origin: string) {
  const standard = agentCardBase(name, origin);
  const cardUri = origin + "/.well-known/agent-card.json";
  const official = await registry.build("build_agent_card", {
    name, description: standard.description, owner_account: agent.owner_account, token_id: agent.token_id,
    agent_uri: cardUri, agent_wallet: agent.agent_wallet, skills: [skill],
  }, z.object({ agent_card_json: z.string(), metadata_hash_hex: hex32 }));
  if (sha256(official.agent_card_json) !== official.metadata_hash_hex) {
    throw new Error("Concordium's built Agent Card bytes do not match its SHA-256");
  }
  const badge = await registry.getBadgeJson(agent.token_address);
  const card = {
    ...standard,
    capabilities: { ...standard.capabilities, extensions: [badge.extension] },
    registrations: [badge.registrations_entry],
  };
  const bytes = Buffer.from(JSON.stringify(card));
  return { bytes, hash: sha256(bytes) };
}
