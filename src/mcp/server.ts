import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { agentIdentifier } from "../concordium/registry.js";
import { paymentRequirements } from "../core/payment.js";
import { agentAuth, paymentProof, resourcePath } from "../core/types.js";
import { createRuntime } from "../server/runtime.js";
import type { Runtime } from "../server/runtime.js";

function data(value: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], structuredContent: value };
}

export function createMcpServer(runtime: Runtime) {
  const server = new McpServer({ name: "verigate", version: "1.0.0" });
  server.registerTool("verigate_inspect_agent", {
    description: "Resolve a CIS-8004 Testnet token by ID or canonical token address. Read live badge, wallet, CIS-8 reference and chain history.",
    inputSchema: { agent: agentIdentifier },
  }, async ({ agent }) => data(await runtime.inspect(agent)));

  server.registerTool("verigate_evaluate_trust", {
    description: "Verify a signed JSON request with optional x402 evidence. A successful decision consumes the caller nonce and any paid receipt.",
    inputSchema: { path: resourcePath, jsonBody: z.string().max(32_768), auth: agentAuth, payment: paymentProof.optional() },
  }, async ({ path, jsonBody, auth, payment }) => {
    try {
      JSON.parse(jsonBody);
    } catch {
      return { isError: true, content: [{ type: "text" as const, text: "jsonBody must contain valid JSON." }] };
    }
    return data({ ...await runtime.evaluate(path, jsonBody, auth, payment) });
  });

  server.registerTool("verigate_create_x402_challenge", {
    description: "Issue a CCD payment challenge bound to the signed caller, gateway origin, premium endpoint and exact JSON body.",
    inputSchema: { jsonBody: z.string().max(32_768), auth: agentAuth },
  }, async ({ jsonBody, auth }) => {
    try {
      JSON.parse(jsonBody);
    } catch {
      return { isError: true, content: [{ type: "text" as const, text: "jsonBody must contain valid JSON." }] };
    }
    const verdict = await runtime.evaluate("/api/agent/premium-intel", jsonBody, auth);
    return data({
      verdict,
      ...(verdict.challenge && { httpStatus: 402, paymentRequired: paymentRequirements(verdict.challenge) }),
    });
  });

  server.registerTool("verigate_verify_audit_chain", {
    description: "Verify the canonical JSONL decision chain against the local SQLite checkpoint.",
    inputSchema: {},
  }, async () => data({ ...runtime.store.snapshot(1).integrity }));

  return server;
}

async function main() {
  const runtime = createRuntime();
  const server = createMcpServer(runtime);
  server.server.onclose = () => runtime.close();
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "MCP startup failed");
    process.exitCode = 1;
  });
}
