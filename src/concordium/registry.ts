import { randomUUID } from "node:crypto";
import { AccountAddress, tokenAddressFromBase58 } from "@concordium/web-sdk";
import { SigningKey } from "ethers";
import { z } from "zod";
import { AGENT_REGISTRY, KEY_REGISTRY, REGISTRY_MCP, REGISTRY_REST } from "./config.js";

export const hex32 = z.string().regex(/^[0-9a-f]{64}$/i).transform((value) => value.toLowerCase());
export const tokenId = z.union([z.string().regex(/^\d{1,20}$/), z.number().int().nonnegative()])
  .refine((id) => /^\d{1,20}$/.test(String(id)) && BigInt(id) <= (1n << 64n) - 1n, "Token ID is outside u64")
  .transform((id) => BigInt(id).toString());
export const tokenAddress = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{10,36}$/);
export const agentIdentifier = z.union([tokenId, tokenAddress]);
export const accountAddress = z.string().min(30).max(56).refine((value) => {
  try {
    return AccountAddress.fromBase58(value).address === value;
  } catch {
    return false;
  }
}, "Invalid Concordium account address");

const contractAddress = z.object({ index: z.number().int(), subindex: z.number().int() });
export const externalKeySchema = z.object({
  namespace: z.string().regex(/^[-a-z0-9]{3,8}:[-_A-Za-z0-9]{1,32}$/),
  key_type: z.enum(["ed25519", "secp256k1-uncompressed", "secp256k1-compressed"]),
  public_key_hex: z.string().regex(/^[0-9a-f]+$/i).transform((value) => value.toLowerCase()),
}).superRefine((key, ctx) => {
  const patterns = {
    ed25519: /^[0-9a-f]{64}$/,
    "secp256k1-uncompressed": /^04[0-9a-f]{128}$/,
    "secp256k1-compressed": /^0[23][0-9a-f]{64}$/,
  };
  if (!patterns[key.key_type].test(key.public_key_hex)) {
    ctx.addIssue({ code: "custom", path: ["public_key_hex"], message: "Invalid key encoding" });
  }
});
export type ExternalKey = z.infer<typeof externalKeySchema>;
export function externalKeysMatch(a: ExternalKey, b: ExternalKey) {
  if (a.namespace !== b.namespace) return false;
  if (a.key_type === "ed25519" || b.key_type === "ed25519") {
    return a.key_type === b.key_type && a.public_key_hex === b.public_key_hex;
  }
  try {
    return SigningKey.computePublicKey("0x" + a.public_key_hex, true) === SigningKey.computePublicKey("0x" + b.public_key_hex, true);
  } catch {
    return false;
  }
}
export const externalReferenceSchema = z.object({
  kind: z.literal("Cis8"),
  contract_address: contractAddress,
  key: externalKeySchema,
});

const status = z.enum(["Active", "Revoked"]);
const agentSchema = z.object({
  network: z.literal("testnet"),
  token_address: tokenAddress,
  token_id: tokenId,
  owner_account: accountAddress,
  status,
  agent_uri: z.string().nullish().transform((value) => value ?? null),
  metadata_hash_hex: hex32.nullish().transform((value) => value ?? null),
  agent_wallet: z.string().nullish().transform((value) => value ?? null),
  external_reference: z.unknown().optional().transform((value) => value ?? null),
  registered_at: z.string().optional(),
});
export type AgentRecord = z.infer<typeof agentSchema>;

const agentListSchema = z.object({
  network: z.literal("testnet"),
  count: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  agents: z.array(agentSchema.omit({ token_address: true }).extend({ token_address: tokenAddress.optional() })),
});
export type AgentList = z.infer<typeof agentListSchema>;

const activeSchema = z.object({ active: z.boolean(), exists: z.boolean(), status: status.nullish() });
const walletSchema = z.object({ agent_wallet: z.string().nullable().optional().transform((value) => value ?? null) });
const ownerSchema = z.object({
  network: z.literal("testnet"),
  owner: accountAddress,
  external_key: externalKeySchema,
  status: z.literal("Active"),
});

const cardSchema = z.object({
  network: z.literal("testnet"),
  token_id: tokenId,
  on_chain_uri: z.string().nullish(),
  on_chain_hash_hex: hex32.nullish(),
  fetched: z.object({ http_status: z.number().optional(), sha256_hex: hex32.optional() }).nullish(),
  match: z.boolean().optional(),
});
const badgeSchema = z.object({
  network: z.literal("testnet"),
  token_address: tokenAddress,
  token_id: tokenId,
  badge_valid: z.boolean(),
  card_sha256: hex32.nullish(),
  on_chain: z.object({
    owner_account: accountAddress,
    status,
    agent_uri: z.string().nullish(),
    metadata_hash_hex: hex32.nullish(),
  }),
});
export type CardVerification = z.infer<typeof cardSchema>;
export type BadgeVerification = z.infer<typeof badgeSchema>;
export type AgentStatus = z.infer<typeof activeSchema>;

export const signReadySchema = z.object({
  receive_name: z.string().regex(/^[A-Za-z][\w-]*\.[A-Za-z][\w-]*$/),
  parameter_json: z.unknown(),
  parameter_hex: z.string().regex(/^(?:[0-9a-f]{2})+$/i),
  contract_address: contractAddress,
  sender: accountAddress,
  suggested_energy: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)]),
});
export type SignReady = z.infer<typeof signReadySchema>;

const builders = {
  build_agent_card: true,
  build_register: true,
  build_cis8_canonical_bytes: true,
  build_cis8_register: true,
  build_set_agent_wallet: true,
  set_agent_wallet_canonical_bytes: true,
  build_set_agent_uri: true,
  build_set_external_reference: true,
  build_transfer: true,
  build_revoke: true,
} as const;

export class RegistryError extends Error {
  constructor(public readonly operation: string, public readonly upstreamStatus?: number) {
    super(upstreamStatus ? `${operation} returned HTTP ${upstreamStatus}` : `${operation} failed`);
    this.name = "RegistryError";
  }
}

function officialTokenId(address: string) {
  try {
    const { id, contract } = tokenAddressFromBase58(address);
    if (contract.index === BigInt(AGENT_REGISTRY.index) && contract.subindex === 0n && /^[a-f0-9]{16}$/i.test(id)) {
      return Buffer.from(id, "hex").readBigUInt64LE().toString();
    }
  } catch {
    return null;
  }
  return null;
}
export class ConcordiumRegistry {
  constructor(private readonly transport: typeof fetch = fetch) {}

  private async fetchRegistry(operation: string, url: string, options: RequestInit) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.transport(url, { ...options, signal: AbortSignal.timeout(8_000) });
        if (attempt === 0 && [408, 502, 503, 504].includes(response.status)) {
          await response.body?.cancel();
        } else {
          return response;
        }
      } catch {
        if (attempt === 1) throw new RegistryError(operation);
      }
      await new Promise((resume) => setTimeout(resume, 300));
    }
    throw new RegistryError(operation);
  }

  private async call<T>(name: string, arguments_: object, decoder: z.ZodType<T>, scoped = true): Promise<T> {
    const id = randomUUID();
    const response = await this.fetchRegistry(name, REGISTRY_MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id, method: "tools/call",
        params: { name, arguments: scoped ? { ...arguments_, network: "testnet" } : arguments_ },
      }),

      redirect: "error",
    });
    if (!response.ok) throw new RegistryError(name, response.status);
    const envelope = z.object({
      jsonrpc: z.literal("2.0"), id: z.literal(id),
      result: z.object({
        isError: z.boolean().optional(),
        structuredContent: z.unknown().optional(),
        content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
      }),
    }).safeParse(await response.json());
    if (!envelope.success || envelope.data.result.isError) throw new RegistryError(name);
    const { structuredContent, content } = envelope.data.result;
    const [part] = content ?? [];
    try {
      if (structuredContent !== undefined) return decoder.parse(structuredContent);
      if (content?.length === 1 && part?.type === "text" && part.text !== undefined) {
        return decoder.parse(JSON.parse(part.text));
      }
    } catch {
      throw new RegistryError(name);
    }
    throw new RegistryError(name);
  }

  private async rest<T>(operation: string, address: string, decoder: z.ZodType<T>): Promise<T> {
    const response = await this.fetchRegistry(operation, `${REGISTRY_REST}/v1/${operation}/${encodeURIComponent(address)}?network=testnet`, {
      headers: { Accept: "application/json" }, redirect: "error",
    });
    if (!response.ok) throw new RegistryError(operation, response.status);
    const decoded = decoder.safeParse(await response.json());
    if (!decoded.success) throw new RegistryError(operation);
    return decoded.data;
  }

  agentOf(id: string) {
    return this.call("agent_of", { token_id: tokenId.parse(id) }, agentSchema.nullable());
  }

  parseTokenAddress(address: string) {
    return this.call("parse_token_address", { token_address: tokenAddress.parse(address) }, z.object({
      contract_index: z.coerce.number().int(),
      contract_subindex: z.coerce.number().int(),
      token_id: tokenId,
    }), false);
  }

  async agentByTokenAddress(address: string) {
    tokenAddress.parse(address);
    const id = officialTokenId(address);
    if (id === null) return null;
    const result = await this.call("agent_by_token_address", { token_address: address }, agentSchema.nullable());
    if (result && (result.token_address !== address || result.token_id !== id)) {
      throw new RegistryError("agent_by_token_address");
    }
    return result;
  }

  async resolve(identifier: string) {
    const id = agentIdentifier.parse(identifier);
    if (!/^\d+$/.test(id)) return this.agentByTokenAddress(id);
    const result = await this.agentOf(id);
    if (result && (result.token_id !== id || officialTokenId(result.token_address) !== id)) throw new RegistryError("agent_of");
    return result;
  }

  isActive(id: string) {
    return this.call("is_active", { token_id: tokenId.parse(id) }, activeSchema);
  }

  verifyAgentCard(id: string) {
    return this.call("verify_agent_card", { token_id: tokenId.parse(id), fetch: true }, cardSchema);
  }

  verifyAgentCardRest(address: string) {
    return this.rest("verify-agent-card", tokenAddress.parse(address), cardSchema);
  }

  checkBadge(id: string) {
    return this.rest("check-badge", tokenAddress.parse(id), badgeSchema);
  }

  getBadgeJson(address: string) {
    return this.rest("get-badge-json", tokenAddress.parse(address), z.object({
      extension: z.record(z.string(), z.unknown()),
      registrations_entry: z.record(z.string(), z.unknown()),
    }));
  }

  async ownerOfKey(key: ExternalKey) {
    const normalized = externalKeySchema.parse(key);
    const record = await this.call("owner_of_key", { external_key: normalized }, ownerSchema.nullable());
    if (!record) return null;
    if (!externalKeysMatch(record.external_key, normalized)) throw new RegistryError("owner_of_key");
    return record.owner;
  }

  getAgentWallet(id: string) {
    return this.call("get_agent_wallet", { token_id: tokenId.parse(id) }, walletSchema);
  }

  listAgents(limit = 20, offset = 0, filter?: z.infer<typeof status>) {
    return this.call("list_agents", { limit, offset, status: filter }, agentListSchema);
  }

  agentHistory(id: string, limit = 100) {
    return this.call("agent_history", { token_id: tokenId.parse(id), limit }, z.object({
      network: z.literal("testnet"), events: z.array(z.object({
        event_name: z.string(), tx_hash: hex32, timestamp: z.string(), block_height: z.number(),
      })),
    }));
  }

  async contractInfo() {
    const info = await this.call("contract_info", {}, z.object({
      network: z.literal("testnet"),
      cis8004_contract: contractAddress, cis8_contract: contractAddress,
      cis8004_module_ref: hex32, cis8_module_ref: hex32,
      supported_standards: z.array(z.string()),
    }));
    if (info.cis8004_contract.index !== AGENT_REGISTRY.index || info.cis8004_contract.subindex !== AGENT_REGISTRY.subindex ||
        info.cis8_contract.index !== KEY_REGISTRY.index || info.cis8_contract.subindex !== KEY_REGISTRY.subindex ||
        !info.supported_standards.includes("CIS-8004")) throw new RegistryError("contract_info");
    return info;
  }

  networkStatus() {
    return this.call("network_status", {}, z.object({
      network: z.literal("testnet"), node_url: z.string(), latest_block_height: z.number(), latest_block_hash: hex32,
    }));
  }

  capabilities() {
    return this.call("agent_registry_capabilities", {}, z.object({
      network: z.literal("testnet"), available_tools: z.array(z.string()),
    }));
  }

  build<T>(tool: keyof typeof builders, args: object, decoder: z.ZodType<T>) {
    return this.call(tool, args, decoder);
  }
}
