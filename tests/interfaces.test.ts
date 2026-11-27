import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { auditCsv, verifyChain } from "../src/audit/ledger.js";
import { sha256 } from "../src/core/crypto.js";
import { evaluateTrustGate } from "../src/core/gate.js";
import type { TrustRequest } from "../src/core/types.js";
import { inspectionPolicy, quotePolicy } from "../src/core/types.js";
import { createMcpServer } from "../src/mcp/server.js";
import { pack } from "../src/server/codec.js";
import { buildGateway } from "../src/server/gateway.js";
import { createRuntime } from "../src/server/runtime.js";
import { fixture } from "./fixtures.js";

function localRuntime() {
  const f = fixture();
  const runtime = createRuntime({ directory: f.directory, env: { VERIGATE_ADMIN_TOKEN: "test-operator-token" } });
  const scope = { method: "POST", path: "/api/agent/premium-intel", audience: runtime.origin, bodySha256: sha256(f.body) } as const;
  runtime.evaluate = (path, body, auth, payment) => evaluateTrustGate({
    ...scope, path, mode: "testnet", agent: auth?.agent ?? f.caller.token_address, auth, payment,
    bodySha256: sha256(body), provider: async () => f.service,
  }, path.endsWith("/quote") ? quotePolicy : f.policy, f.deps);
  runtime.inspect = async (agent) => {
    const request: TrustRequest = { ...scope, mode: "inspection", agent, method: "GET" };
    return { ...await evaluateTrustGate(request, inspectionPolicy, f.deps), history: [], historyAvailable: true };
  };
  return { f, runtime };
}

describe("HTTP gateway", () => {
  it("serves paywall, fails closed without a signature and exports the same audit chain", async () => {
    const { f, runtime } = localRuntime();
    const { app } = await buildGateway(runtime);
    try {
      const invalid = await app.inject({ method: "POST", url: "/api/agent/quote", payload: {} });
      expect(invalid.statusCode).toBe(401);

      const auth = f.request().auth!;
      const challenge = await app.inject({
        method: "POST", url: "/api/agent/premium-intel", payload: f.body,
        headers: { "x-verigate-auth": pack(auth), "content-type": "application/json" },
      });
      expect(challenge.statusCode).toBe(402);
      const encoded = challenge.headers["payment-required"];
      expect(typeof encoded).toBe("string");
      const header = JSON.parse(Buffer.from(String(encoded), "base64").toString("utf8"));
      expect(header).toMatchObject({ x402Version: 2, accepts: [{ amount: "250000", asset: "CCD", extra: { nonce: expect.any(String), memoHex: expect.any(String) } }] });

      const altered = await app.inject({
        method: "POST", url: "/api/agent/premium-intel", payload: '{"query": "registry"}',
        headers: { "x-verigate-auth": pack(f.request().auth), "content-type": "application/json" },
      });
      expect(altered.json().verdict.reasons).toContain("CALLER_SIGNATURE_INVALID");
      expect((await app.inject("/api/audit/ledger")).statusCode).toBe(401);
      const headers = { authorization: "Bearer test-operator-token" };
      const audit = await app.inject({ url: "/api/audit/ledger", headers });
      const exported = await app.inject({ url: "/api/audit/export.json", headers });
      const csv = await app.inject({ url: "/api/audit/export.csv", headers });
      expect(audit.json().integrity.valid).toBe(true);
      expect(exported.json().integrity.head).toBe(audit.json().integrity.head);
      expect(csv.body).toBe(auditCsv(exported.json().entries));
      expect(verifyChain(f.store.snapshot().raw).valid).toBe(true);
      expect((await app.inject("/.well-known/agent-card.json")).json().type).toContain("registration-v1");
      const a2a = await app.inject({ method: "POST", url: "/a2a/v1/message:send", payload: {
        message: { role: "ROLE_USER", messageId: "test-message", parts: [{ data: { operation: "inspect", agent: f.caller.token_id } }] },
      } });
      expect(a2a.json().message.parts[0].data.checks).toHaveLength(7);
    } finally {
      await app.close();
      f.cleanup();
    }
  });
});

describe("MCP tools", () => {
  it("executes all four tools through the MCP client protocol", async () => {
    const { f, runtime } = localRuntime();
    const server = createMcpServer(runtime);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "verigate-vitest", version: "1.0.0" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
        "verigate_create_x402_challenge", "verigate_evaluate_trust", "verigate_inspect_agent", "verigate_verify_audit_chain",
      ]);
      const inspect = await client.callTool({ name: "verigate_inspect_agent", arguments: { agent: f.caller.token_id } });
      expect(inspect.structuredContent).toMatchObject({ mode: "inspection", agent: { token_id: f.caller.token_id } });
      const evaluate = await client.callTool({ name: "verigate_evaluate_trust", arguments: {
        path: "/api/agent/premium-intel", jsonBody: f.body, auth: f.request().auth,
      } });
      expect(evaluate.structuredContent).toMatchObject({ decision: "DENY", challenge: { amount: "250000" } });
      const challenge = await client.callTool({ name: "verigate_create_x402_challenge", arguments: {
        jsonBody: f.body, auth: f.request().auth,
      } });
      expect(challenge.structuredContent).toMatchObject({ httpStatus: 402, paymentRequired: { x402Version: 2 } });
      const audit = await client.callTool({ name: "verigate_verify_audit_chain" });
      expect(audit.structuredContent).toMatchObject({ valid: true, entries: 3 });
    } finally {
      await client.close();
      await server.close();
      runtime.store.close();
      f.cleanup();
    }
  });

  it("initializes a real stdio MCP process with protocol-only stdout", async () => {
    const directory = mkdtempSync(join(tmpdir(), "verigate-mcp-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--disable-warning=ExperimentalWarning", "--import", "tsx", "src/mcp/server.ts"],
      env: { VERIGATE_STATE_DIR: directory, VERIGATE_DEMO: "0" },
      stderr: "pipe",
    });
    const client = new Client({ name: "verigate-stdio-check", version: "1.0.0" });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools).toHaveLength(4);
      expect((await client.callTool({ name: "verigate_verify_audit_chain" })).structuredContent).toMatchObject({ valid: true, entries: 0 });
    } finally {
      await client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
