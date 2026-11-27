import { z } from "zod";
import { canonicalJson, hashJson } from "../core/crypto.js";
import { hex32 } from "../concordium/registry.js";

export const GENESIS_HASH = "0".repeat(64);

export const decisionSchema = z.object({
  timestamp: z.iso.datetime(),
  mode: z.enum(["testnet", "inspection", "scenario"]),
  request_method: z.enum(["GET", "POST"]),
  request_path: z.string(),
  decision: z.enum(["ALLOW", "DENY"]),
  reason_codes: z.array(z.string()),
  token_address: z.string().nullable(),
  owner_account: z.string().nullable(),
  agent_card_sha256: hex32.nullable(),
  cis8_key_bound: z.boolean(),
  x402_tx_hash: hex32.nullable(),
  ccdscan_url: z.url().nullable(),
  policy_version: z.string(),
}).strict();

export type DecisionData = z.infer<typeof decisionSchema>;

export const entrySchema = decisionSchema.extend({
  sequence: z.number().int().positive(),
  prevHash: hex32,
  entryHash: hex32,
}).strict();
export type AuditEntry = z.infer<typeof entrySchema>;

export function createEntry(input: DecisionData, sequence: number, prevHash: string): AuditEntry {
  const unsigned = { ...decisionSchema.parse(input), sequence, prevHash };
  return { ...unsigned, entryHash: hashJson(unsigned) };
}

export interface ChainState {
  valid: boolean;
  entries: number;
  head: string;
  invalidLine?: number;
  error?: string;
}

export function verifyChain(raw: string, checkpoint?: { entries: number; head: string }): ChainState {
  let count = 0;
  let head = GENESIS_HASH;
  const broken = (error: string): ChainState => ({ valid: false, entries: count, head, invalidLine: count + 1, error });
  for (const line of raw === "" ? [] : raw.split("\n").slice(0, -1)) {
    try {
      const entry = entrySchema.parse(JSON.parse(line));
      const { entryHash, ...unsigned } = entry;
      if (canonicalJson(entry) !== line || entry.sequence !== count + 1 || entry.prevHash !== head ||
          entryHash !== hashJson(unsigned)) return broken("Entry hash, encoding or position mismatch");
      head = entryHash;
      count++;
    } catch {
      return broken("Invalid audit record");
    }
  }
  if (raw && !raw.endsWith("\n")) return broken("Missing final newline");
  if (checkpoint && (checkpoint.entries !== count || checkpoint.head !== head)) return broken("Ledger disagrees with checkpoint");
  return { valid: true, entries: count, head };
}

const columns = [
  "sequence", "timestamp", "mode", "request_method", "request_path", "decision", "reason_codes", "token_address",
  "owner_account", "agent_card_sha256", "cis8_key_bound", "x402_tx_hash", "ccdscan_url", "policy_version", "prevHash", "entryHash",
] as const satisfies readonly (keyof AuditEntry)[];

export function auditCsv(entries: AuditEntry[]) {
  const value = (data: AuditEntry[keyof AuditEntry]) => {
    let text = Array.isArray(data) ? data.join("|") : String(data ?? "");
    if (/^[=+@\-\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return [columns.join(","), ...entries.map((entry) => columns.map((key) => value(entry[key])).join(",")), ""].join("\r\n");
}
