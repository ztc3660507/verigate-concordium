import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { GateStore } from "../audit/store.js";
import { explorerTransaction } from "../concordium/config.js";
import { ConcordiumTestnetNode } from "../concordium/node.js";
import { accountAddress, ConcordiumRegistry, hex32, tokenAddress, tokenId } from "../concordium/registry.js";
import { agentCardBase, keyFromSeed } from "../concordium/registration.js";
import { sha256 } from "../core/crypto.js";
import { evaluateTrustGate, verifyProvider } from "../core/gate.js";
import type { TrustProviders } from "../core/gate.js";
import { inspectionPolicy, premiumPolicy, quotePolicy } from "../core/types.js";
import type { AgentAuth, PaymentProof } from "../core/types.js";

const evidenceItem = z.object({
  address: accountAddress, tokenId, tokenAddress,
  registrationTx: hex32, bindingTx: hex32.optional(), transferTx: hex32.optional(), revokeTx: hex32.optional(),
  cardTx: hex32.optional(), cardHash: hex32.optional(), cardUri: z.url().optional(),
});
const evidenceSchema = z.object({ network: z.literal("testnet"), agents: z.object({
  provider: evidenceItem.optional(), caller: evidenceItem.optional(), transfer: evidenceItem.optional(),
  revoked: evidenceItem.optional(), tampered: evidenceItem.optional(),
}) });
export type Evidence = z.infer<typeof evidenceSchema>["agents"];

function readIfPresent(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
}

export function readTestnetEvidence(): Evidence {
  const raw = readIfPresent("docs-ref/verigate-testnet.json");
  return raw ? evidenceSchema.parse(JSON.parse(raw)).agents : {};
}

export function createRuntime(options: { directory?: string; env?: NodeJS.ProcessEnv } = {}) {
  const env = options.env ?? process.env;
  const registry = new ConcordiumRegistry();
  const node = new ConcordiumTestnetNode();
  const store = new GateStore(resolve(options.directory ?? env.VERIGATE_STATE_DIR ?? "data"));
  const evidence = readTestnetEvidence();
  const originUrl = new URL(env.VERIGATE_PUBLIC_ORIGIN ?? "http://127.0.0.1:4317");
  if (originUrl.origin !== originUrl.href.slice(0, -1) || !["https:", "http:"].includes(originUrl.protocol)) {
    throw new Error("VERIGATE_PUBLIC_ORIGIN must be one HTTP or HTTPS origin without a path");
  }
  const origin = originUrl.origin;
  const sandbox = env.VERIGATE_DEMO === "1";
  const host = env.VERIGATE_HOST ?? "127.0.0.1";
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(host);
  const adminToken = env.VERIGATE_ADMIN_TOKEN || undefined;
  if (!loopback && !adminToken) throw new Error("Set VERIGATE_ADMIN_TOKEN to expose the server outside loopback");
  if (sandbox && !loopback) throw new Error("The spend-enabled demo must be bound to loopback");
  const accountToken = env.VERIGATE_PROVIDER_TOKEN ?? (sandbox ? evidence.provider?.tokenAddress : undefined);
  const providerSeed = env.VERIGATE_PROVIDER_EXTERNAL_SEED ?? (sandbox ? readIfPresent("keys/provider-external.hex") : undefined);
  const providerScheme = z.enum(["ed25519", "ethereum"]).parse(env.VERIGATE_PROVIDER_SCHEME ?? "ed25519");
  const providerKey = providerSeed ? keyFromSeed(providerSeed, providerScheme) : undefined;
  const demoSponsor = sandbox && providerKey?.key_type === "ed25519" ? evidence.provider?.address : undefined;
  const relayerAccount = env.VERIGATE_RELAYER_ACCOUNT ?? demoSponsor;
  const relayerKey = env.VERIGATE_RELAYER_ED25519 ?? (demoSponsor ? providerKey?.public_key_hex : undefined);
  if (Boolean(relayerAccount) !== Boolean(relayerKey)) throw new Error("Set both sponsor account and Ed25519 public key");
  const relayer = relayerAccount && relayerKey
    ? { account: accountAddress.parse(relayerAccount), publicKeyHex: hex32.parse(relayerKey) } : undefined;
  const amount = z.string().regex(/^[1-9]\d{0,19}$/).refine((value) => BigInt(value) <= (1n << 64n) - 1n)
    .parse(env.VERIGATE_PRICE_MICROCCD ?? "250000");
  const dependencies: TrustProviders = {
    registry, store, finalizedTransfer: (hash) => node.finalizedTransfer(hash), now: Date.now, relayer,
  };

  function provider() {
    return accountToken && providerKey ? verifyProvider(accountToken, providerKey, registry) : Promise.resolve(null);
  }

  function policy(path: string) {
    return path === "/api/agent/premium-intel" ? premiumPolicy(amount) : quotePolicy;
  }

  function evaluate(path: string, body: Uint8Array | string, auth: AgentAuth | undefined, payment?: PaymentProof, invalidPayment = false) {
    return evaluateTrustGate({
      agent: auth?.agent ?? "", auth, payment, invalidPayment,
      method: "POST", path, bodySha256: sha256(body), audience: origin, provider, mode: "testnet",
    }, policy(path), dependencies);
  }

  async function inspect(id: string) {
    const verdict = await evaluateTrustGate({
      agent: id, method: "GET", path: "/api/live/inspect", bodySha256: sha256(""), audience: origin, mode: "inspection",
    }, inspectionPolicy, dependencies);
    const history = verdict.agent ? await registry.agentHistory(verdict.agent.token_id, 50).catch(() => null) : null;
    return {
      ...verdict,
      history: history?.events.map((event) => ({ ...event, ccdscan: explorerTransaction(event.tx_hash) })) ?? [],
      historyAvailable: history !== null,
    };
  }

  function cardBytes() {
    const file = resolve("public/.well-known/agent-card.json");
    return existsSync(file) ? readFileSync(file) : Buffer.from(JSON.stringify(agentCardBase("VeriGate", origin)));
  }

  return {
    registry, node, store, dependencies, evidence, amount, origin, host, adminToken, sandbox,
    demoAvailable: sandbox && !!providerSeed && !!evidence.caller && existsSync("keys/testnet-seed.hex") && existsSync("keys/caller-external.hex"),
    close: () => { node.close(); store.close(); },
    port: z.coerce.number().int().min(1).max(65535).parse(env.VERIGATE_PORT ?? 4317),
    webOrigin: env.VERIGATE_WEB_ORIGIN,
    provider, providerSeed, providerKey, inspect, policy, evaluate, cardBytes,
  };
}
export type Runtime = ReturnType<typeof createRuntime>;
