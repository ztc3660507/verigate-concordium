import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../core/crypto.js";
import { challengeSchema } from "../core/types.js";
import type { Challenge } from "../core/types.js";
import { createEntry, entrySchema, GENESIS_HASH, verifyChain } from "./ledger.js";
import type { AuditEntry, DecisionData } from "./ledger.js";

export interface Claim {
  kind: "request" | "payment-nonce" | "transaction" | "voucher";
  id: string;
}

export class ReplayError extends Error {
  constructor(readonly kind: Claim["kind"]) {
    super("Single-use evidence has already been consumed");
  }
}

export class GateStore {
  readonly ledgerPath: string;
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.ledgerPath = join(directory, "ledger.jsonl");
    this.db = new DatabaseSync(join(directory, "state.sqlite"), { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS claims (
        kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (kind, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS challenges (
        nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS challenge_expiry ON challenges (expires);
      CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS decisions (
        sequence INTEGER PRIMARY KEY, entry_hash TEXT NOT NULL UNIQUE, line TEXT NOT NULL
      ) STRICT;
    `);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private readJsonl(): string {
    try {
      return readFileSync(this.ledgerPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  private canonicalLedger(): string {
    const rows = this.db.prepare("SELECT line FROM decisions ORDER BY sequence").all() as { line: string }[];
    return rows.map(({ line }) => line + "\n").join("");
  }

  private checkpoint() {
    const row = this.db.prepare("SELECT sequence, entry_hash FROM decisions ORDER BY sequence DESC LIMIT 1").get() as
      { sequence: number; entry_hash: string } | undefined;
    return { entries: row?.sequence ?? 0, head: row?.entry_hash ?? GENESIS_HASH };
  }

  private sync() {
    // SQLite is authoritative for crash recovery. A divergent byte fails closed.
    const raw = this.readJsonl();
    const canonical = this.canonicalLedger();
    if (!canonical.startsWith(raw) || !verifyChain(canonical, this.checkpoint()).valid) {
      throw new Error("Audit chain integrity failed");
    }
    if (canonical.length > raw.length) {
      appendFileSync(this.ledgerPath, canonical.slice(raw.length), { encoding: "utf8", flush: true, mode: 0o600 });
    }
  }

  getChallenge(nonce: string): Challenge | null {
    const row = this.db.prepare("SELECT payload FROM challenges WHERE nonce = ?").get(nonce) as { payload: string } | undefined;
    return row ? challengeSchema.parse(JSON.parse(row.payload)) : null;
  }

  claimUsed(claim: Claim) {
    return this.db.prepare("SELECT 1 FROM claims WHERE kind = ? AND id = ?").get(claim.kind, claim.id) !== undefined;
  }

  record(data: DecisionData, claims: Claim[] = [], challenge?: Challenge): AuditEntry {
    const entry = this.transaction(() => {
      this.sync();
      const consume = this.db.prepare("INSERT OR IGNORE INTO claims(kind, id) VALUES (?, ?)");
      for (const claim of claims) {
        if (consume.run(claim.kind, claim.id).changes !== 1) throw new ReplayError(claim.kind);
      }
      if (challenge) {
        this.db.prepare("DELETE FROM challenges WHERE expires < ?").run(challenge.issuedAt - 86_400_000);
        this.db.prepare("INSERT INTO challenges(nonce, expires, payload) VALUES (?, ?, ?)")
          .run(challenge.nonce, challenge.expiresAt, canonicalJson(challenge));
      }
      const previous = this.checkpoint();
      const next = createEntry(data, previous.entries + 1, previous.head);
      this.db.prepare("INSERT INTO decisions (sequence, entry_hash, line) VALUES (?, ?, ?)")
        .run(next.sequence, next.entryHash, canonicalJson(next));
      return next;
    });
    this.transaction(() => this.sync());
    return entry;
  }

  snapshot(limit?: number) {
    return this.transaction(() => {
      const raw = this.readJsonl();
      const integrity = verifyChain(raw, this.checkpoint());
      const rows = integrity.valid && raw ? raw.trimEnd().split("\n") : [];
      const entries = (limit === undefined ? rows : rows.slice(-limit)).map((row) => entrySchema.parse(JSON.parse(row)));
      return { integrity, entries, raw };
    });
  }

  acquireLease(name: string, milliseconds: number) {
    const token = randomUUID();
    const now = Date.now();
    const result = this.db.prepare("INSERT INTO leases(name, token, expires) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET token = excluded.token, expires = excluded.expires WHERE leases.expires <= ?")
      .run(name, token, now + milliseconds, now);
    return result.changes === 1 ? token : null;
  }

  releaseLease(name: string, token: string) {
    this.db.prepare("DELETE FROM leases WHERE name = ? AND token = ?").run(name, token);
  }

  close() {
    this.db.close();
  }
}
