import type { AuditEntry, ChainState } from "../../src/audit/ledger";
import type { AgentList } from "../../src/concordium/registry";
import type { PaymentProof, Verdict } from "../../src/core/types";
import type { ScenarioId } from "../../src/demo/scenarios";

export type { AgentList, AuditEntry, ChainState, ScenarioId, Verdict };

export interface Health {
  connected: boolean;
  network: string;
  registry: { index: number; subindex: number };
  keyRegistry: { index: number; subindex: number };
  explorer: string;
  height: number | null;
  blockHash: string | null;
  agent: string;
  agents: Partial<Record<"provider" | "caller" | "transfer" | "revoked" | "tampered", string>>;
  demoAvailable: boolean;
  price: string;
  sponsored: boolean;
}

export interface HistoryEvent {
  event_name: string;
  tx_hash: string;
  timestamp: string;
  block_height: number;
  ccdscan: string;
}

export type Inspection = Verdict & { history: HistoryEvent[]; historyAvailable: boolean };
export interface ScenarioRun { id: ScenarioId; status: number; verdict: Verdict; proof?: PaymentProof; attested?: boolean }
export type AuditData = { integrity: ChainState; entries: AuditEntry[] };

const base = (import.meta.env.VITE_VERIGATE_API_URL as string | undefined)?.replace(/\/+$/, "") ?? "";

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, options: { body?: unknown; token?: string; signal?: AbortSignal; audit?: boolean } = {}): Promise<T> {
  const response = await fetch(base + path, {
    method: options.body === undefined ? "GET" : "POST",
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
    headers: {
      Accept: "application/json",
      ...(options.body !== undefined && { "Content-Type": "application/json" }),
      ...(options.token && { Authorization: "Bearer " + options.token }),
    },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok && !(options.audit && body?.integrity)) {
    throw new ApiError(response.status, body?.message ?? "The gateway did not return a response.");
  }
  return body as T;
}

export async function downloadAudit(format: "json" | "csv", token: string) {
  const response = await fetch(base + "/api/audit/export." + format, {
    headers: token ? { Authorization: "Bearer " + token } : {},
  });
  if (!response.ok) throw new ApiError(response.status, "The ledger export is unavailable.");
  const object = URL.createObjectURL(await response.blob());
  const anchor = document.createElement("a");
  anchor.href = object;
  anchor.download = "verigate-article-12." + format;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(object), 1000);
}

export const compact = (value: string | null | undefined, head = 10, tail = 6) =>
  value && value.length > head + tail + 1 ? value.slice(0, head) + "…" + value.slice(-tail) : (value ?? "—");

export const exactNumber = (value: number) => value.toLocaleString("en-US");

export function ccd(micro: string) {
  const digits = micro.padStart(7, "0");
  const whole = BigInt(digits.slice(0, -6)).toLocaleString("en-US");
  const remainder = digits.slice(-6).replace(/0+$/, "");
  return remainder ? whole + "." + remainder : whole;
}

export function labelFor(id: string, health?: Health) {
  if (id === health?.agents.provider) return "VeriGate";
  if (id === health?.agents.caller) return "VeriGate caller";
  if (id === health?.agents.transfer) return "Transfer probe";
  if (id === health?.agents.revoked) return "Revocation probe";
  if (id === health?.agents.tampered) return "Integrity probe";
  return `Agent #${id}`;
}
