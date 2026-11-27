import { z } from "zod";
import { accountAddress, agentIdentifier, externalKeySchema, hex32, tokenAddress } from "../concordium/registry.js";
import type { AgentRecord, ExternalKey } from "../concordium/registry.js";

export const resources = ["/api/agent/quote", "/api/agent/premium-intel"] as const;
export const resourcePath = z.enum(resources);
export const agentAuth = z.object({
  agent: agentIdentifier,
  key: externalKeySchema,
  nonce: hex32,
  expiresAt: z.number().int().positive(),
  signatureHex: z.string().regex(/^(?:[0-9a-f]{128}|[0-9a-f]{130})$/i),
}).strict();
export type AgentAuth = z.infer<typeof agentAuth>;

const directProof = z.object({ kind: z.literal("transaction"), nonce: hex32, txHash: hex32 }).strict();
const sponsoredProof = z.object({
  kind: z.literal("sponsored-voucher"),
  nonce: hex32,
  txHash: hex32,
  voucherId: hex32,
  signatureHex: z.string().regex(/^[0-9a-f]{128}$/i),
}).strict();
export const paymentProof = z.discriminatedUnion("kind", [directProof, sponsoredProof]);
export type PaymentProof = z.infer<typeof paymentProof>;

export interface ProviderIdentity {
  agent: AgentRecord;
  key: ExternalKey;
}

export interface TrustRequest {
  agent: string;
  auth?: AgentAuth;
  payment?: PaymentProof;
  invalidPayment?: boolean;
  provider?: () => Promise<ProviderIdentity | null>;
  method: "POST" | "GET";
  path: string;
  audience: string;
  bodySha256: string;
  mode: "testnet" | "inspection" | "scenario";
}

export interface TrustPolicy {
  version: string;
  strictCard: boolean;
  requiresBadge: boolean;
  requiresExternalReference: boolean;
  requiresWallet: boolean;
  requiresProvider: boolean;
  payment?: { amount: string; ttlSeconds: number };
}

export const quotePolicy: TrustPolicy = {
  version: "verigate.testnet.v1", strictCard: true, requiresBadge: true, requiresExternalReference: true,
  requiresWallet: false, requiresProvider: true,
};

export const premiumPolicy = (amount: string): TrustPolicy => ({
  ...quotePolicy,
  requiresWallet: true,
  payment: { amount, ttlSeconds: 300 },
});

export const inspectionPolicy: TrustPolicy = {
  ...premiumPolicy("250000"), requiresProvider: false, payment: undefined,
};

export type CheckId = "registry" | "status" | "card" | "key" | "hygiene" | "settlement" | "audit";
export type CheckStatus = "PASS" | "FAIL" | "PENDING" | "SKIPPED";
export interface Check {
  id: CheckId;
  status: CheckStatus;
  code: string;
  detail: string;
  evidence?: Record<string, string | boolean | number | null>;
}

export const challengeSchema = z.object({
  nonce: hex32,
  callerToken: tokenAddress,
  payer: accountAddress,
  providerToken: tokenAddress,
  providerOwner: accountAddress,
  payTo: accountAddress,
  amount: z.string().regex(/^[1-9]\d{0,19}$/),
  route: z.string().startsWith("/"),
  resource: z.url(),
  bodySha256: hex32,
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
  ttlSeconds: z.number().int(),
  sponsored: z.boolean(),
});
export type Challenge = z.infer<typeof challengeSchema>;

export interface Verdict {
  decision: "ALLOW" | "DENY";
  mode: TrustRequest["mode"];
  reasons: string[];
  checks: Check[];
  agent: AgentRecord | null;
  provider?: ProviderIdentity;
  latencyMs: number;
  policyVersion: string;
  links: { registry: string; keys: string; owner?: string; transaction?: string };
  challenge?: Challenge;
  audit: { sequence: number; entryHash: string } | null;
}
