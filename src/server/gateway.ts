import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import cors from "@fastify/cors";
import { z } from "zod";
import { auditCsv } from "../audit/ledger.js";
import { AGENT_REGISTRY, KEY_REGISTRY, TESTNET_CAIP, explorerContract } from "../concordium/config.js";
import { agentIdentifier } from "../concordium/registry.js";
import { responseMessage, signForKey } from "../core/auth.js";
import { sha256 } from "../core/crypto.js";
import { paymentRequirements } from "../core/payment.js";
import { agentAuth, paymentProof, resources } from "../core/types.js";
import type { AgentAuth, PaymentProof } from "../core/types.js";
import { createScenarios, scenarioNames } from "../demo/scenarios.js";
import { pack, unpack } from "./codec.js";
import { createRuntime } from "./runtime.js";
import type { Runtime } from "./runtime.js";

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(12),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  status: z.enum(["Active", "Revoked"]).optional(),
});
const inspectParams = z.object({ id: agentIdentifier });
const requestBytes = new WeakMap<FastifyRequest, Buffer>();
const inputs = z.object({ id: z.enum(scenarioNames), sponsored: z.boolean().default(false) }).strict();

const a2a = z.object({
  message: z.object({
    role: z.literal("ROLE_USER"),
    messageId: z.string().min(1).max(128),
    parts: z.array(z.object({ data: z.object({ operation: z.literal("inspect"), agent: agentIdentifier }).optional() })).max(8),
  }),
});

function bearerMatches(header: string | undefined, token: string) {
  if (!header?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function buildGateway(runtime = createRuntime()) {
  const app = Fastify({ bodyLimit: 32 * 1024, requestTimeout: 120_000, logger: false });
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, raw, done) => {
    const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    requestBytes.set(request, body);
    try {
      done(null, JSON.parse(body.toString("utf8")));
    } catch {
      done(Object.assign(new Error("Use a valid application/json body"), { statusCode: 400 }));
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "INVALID_INPUT", message: "Check the request fields and try again." });
    const statusCode = typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode : 503;
    return reply.code(statusCode < 500 ? statusCode : 503).send({
      error: statusCode < 500 ? "INVALID_REQUEST" : "SERVICE_UNAVAILABLE",
      message: statusCode < 500 ? "Check the request encoding and size." : "VeriGate could not complete this request. Try again shortly.",
    });
  });
  app.addHook("onSend", (request, reply, payload, done) => {
    if (request.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Content-Security-Policy", "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
    done(null, payload);
  });
  if (runtime.webOrigin) {
    const origin = new URL(runtime.webOrigin).origin;
    await app.register(cors, {
      origin, methods: ["GET", "POST"], allowedHeaders: ["Authorization", "Content-Type", "X-VERIGATE-AUTH", "X-PAYMENT", "PAYMENT-SIGNATURE"],
      exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-VERIGATE-ATTESTATION", "X-VERIGATE-PROVIDER", "Content-Disposition"],
    });
  }

  const authorize = async (request: FastifyRequest, reply: FastifyReply) => {
    if (runtime.adminToken && !bearerMatches(request.headers.authorization, runtime.adminToken)) {
      return reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: "AUDIT_ACCESS_REQUIRED", message: "Enter the operator access token." });
    }
  };

  const scenarios = createScenarios(runtime, app);
  app.get("/api/live/status", async () => {
    const settings = {
      network: TESTNET_CAIP, registry: AGENT_REGISTRY, keyRegistry: KEY_REGISTRY, explorer: explorerContract(),
      demoAvailable: runtime.demoAvailable, agent: runtime.evidence.provider?.tokenId ?? "1",
      price: runtime.amount, sponsored: !!runtime.dependencies.relayer,
      agents: Object.fromEntries(Object.entries(runtime.evidence).map(([name, record]) => [name, record.tokenId])),
    };
    try {
      const [network] = await Promise.all([runtime.registry.networkStatus(), runtime.registry.contractInfo()]);
      return { ...settings, connected: true, height: network.latest_block_height, blockHash: network.latest_block_hash };
    } catch {
      return { ...settings, connected: false, height: null, blockHash: null };
    }
  });
  app.get("/api/live/agents", (request) => {
    const query = listQuery.parse(request.query);
    return runtime.registry.listAgents(query.limit, query.offset, query.status);
  });
  app.get("/api/live/inspect/:id", (request) => runtime.inspect(inspectParams.parse(request.params).id));
  app.get("/api/agent/provider", async (_request, reply) => {
    const provider = await runtime.provider();
    if (!provider) return reply.code(503).send({ error: "PROVIDER_BADGE_UNAVAILABLE", message: "The VeriGate service badge could not be verified." });
    return { ...provider, agentCard: runtime.origin + "/.well-known/agent-card.json", audience: runtime.origin, network: TESTNET_CAIP, sponsor: runtime.dependencies.relayer ?? null };
  });

  for (const path of resources) {
    app.post(path, async (request, reply) => {
      const rawAuth = request.headers["x-verigate-auth"];
      const xPayment = request.headers["x-payment"];
      const paymentSignature = request.headers["payment-signature"];
      let auth: AgentAuth | undefined;
      let proof: PaymentProof | undefined;
      let invalid = xPayment !== undefined && paymentSignature !== undefined && xPayment !== paymentSignature;
      try {
        if (typeof rawAuth === "string") auth = unpack(rawAuth, agentAuth);
      } catch {
        auth = undefined;
      }
      try {
        const submitted = xPayment ?? paymentSignature;
        if (submitted !== undefined) {
          if (typeof submitted !== "string") throw new Error("Duplicate payment header");
          proof = unpack(submitted, paymentProof);
        }
      } catch {
        invalid = true;
      }
      const verdict = await runtime.evaluate(path, requestBytes.get(request) ?? Buffer.alloc(0), auth, proof, invalid);
      const code = verdict.decision === "ALLOW" ? 200 :
        verdict.challenge ? 402 :
        verdict.reasons.some((reason) => reason.endsWith("_UNAVAILABLE")) ? 503 :
        verdict.reasons.includes("REGISTRY_UNAVAILABLE") && !auth ? 401 : 403;
      const actualCode = !auth && verdict.audit ? 401 : code;
      if (verdict.challenge) reply.header("PAYMENT-REQUIRED", pack(paymentRequirements(verdict.challenge)));
      if (verdict.decision === "ALLOW" && verdict.links.transaction) {
        reply.header("PAYMENT-RESPONSE", pack({ success: true, network: TESTNET_CAIP, transaction: proof?.txHash, payer: verdict.agent?.owner_account }));
      }
      const service = verdict.provider;
      if (service) reply.header("X-VERIGATE-PROVIDER", service.agent.token_address);

      const content = JSON.stringify({
        verdict,
        ...(verdict.challenge ? { paymentRequired: paymentRequirements(verdict.challenge) } : {}),
        ...(verdict.decision === "ALLOW" ? {
          result: path === "/api/agent/quote"
            ? { currency: "CCD", unit: "microCCD", premiumPrice: runtime.amount, payTo: service?.agent.agent_wallet }
            : { product: "Registry Integrity Report", network: TESTNET_CAIP, registry: AGENT_REGISTRY,
              keyRegistry: KEY_REGISTRY, commit: verdict.audit?.entryHash, finalizedReceipt: verdict.links.transaction },
        } : {}),
      });

      if (auth && service && runtime.providerSeed && (actualCode === 200 || actualCode === 402)) {
        const providerToken = service.agent.token_address;
        const signatureHex = signForKey(service.key, responseMessage({
          providerToken, audience: runtime.origin, nonce: auth.nonce, path, status: actualCode, bodySha256: sha256(content),
        }), runtime.providerSeed);
        reply.header("X-VERIGATE-ATTESTATION", pack({ token: providerToken, signatureHex }));
      }
      return reply.code(actualCode).type("application/json").send(content);
    });
  }

  app.post("/a2a/v1/message:send", async (request, reply) => {
    const { message } = a2a.parse(request.body);
    const skill = message.parts.find((part) => part.data)?.data;
    if (!skill) return reply.code(400).send({ code: 3, message: "Send a data part with operation inspect and a Testnet agent identifier." });
    const result = await runtime.inspect(skill.agent);
    return { message: { role: "ROLE_AGENT", messageId: randomUUID(), parts: [{ data: result }] } };
  });

  app.get("/api/audit/ledger", { preHandler: authorize }, async (_request, reply) => {
    const { integrity, entries } = runtime.store.snapshot(100);
    return reply.code(integrity.valid ? 200 : 503).send({ integrity, entries: entries.toReversed() });
  });
  app.get("/api/audit/export.json", { preHandler: authorize }, async (_request, reply) => {
    const { integrity, entries } = runtime.store.snapshot();
    if (!integrity.valid) return reply.code(503).send({ error: "AUDIT_INTEGRITY_FAILED", integrity });
    return reply.header("Content-Disposition", 'attachment; filename="verigate-article-12.json"').send({ integrity, entries });
  });
  app.get("/api/audit/export.csv", { preHandler: authorize }, async (_request, reply) => {
    const { integrity, entries } = runtime.store.snapshot();
    if (!integrity.valid) return reply.code(503).send({ error: "AUDIT_INTEGRITY_FAILED", integrity });
    return reply.header("Content-Disposition", 'attachment; filename="verigate-article-12.csv"').type("text/csv; charset=utf-8").send(auditCsv(entries));
  });
  app.post("/api/simulate/scenario", { preHandler: authorize }, async (request, reply) => {
    if (!runtime.demoAvailable || request.headers["sec-fetch-site"] === "cross-site" ||
        !["127.0.0.1", "localhost", "[::1]", "::1"].includes(request.hostname)) {
      return reply.code(403).send({ error: "DEMO_DISABLED", message: "Open a local VeriGate session with Testnet demo mode enabled." });
    }
    const { id, sponsored } = inputs.parse(request.body);
    try {
      return { id, ...(await scenarios.run(id, sponsored)) };
    } catch (error) {
      return reply.code(503).send({ error: "SCENARIO_UNAVAILABLE", message: error instanceof Error ? error.message : "Try the scenario again." });
    }
  });
  app.get("/api/setup/wallet", { preHandler: authorize }, async (_request, reply) => {
    const file = resolve("data/wallet-registration.json");
    if (!existsSync(file)) return reply.code(404).send({ error: "SETUP_NOT_PREPARED", message: "Generate a wallet payload with the build-registration command." });
    const prepared = z.object({ uri: z.url(), metadata_hash: z.string(), transactions: z.array(z.object({ receive_name: z.string() }).passthrough()) }).passthrough()
      .parse(JSON.parse(readFileSync(file, "utf8")));
    let hostedMatches = false;
    if (prepared.transactions.some((tx) => tx.receive_name.endsWith(".register") || tx.receive_name.endsWith(".setAgentURI"))) {
      const uri = new URL(prepared.uri);
      if (uri.protocol === "https:") {
        try {
          const hosted = await fetch(uri, { redirect: "error", signal: AbortSignal.timeout(7_000) });
          hostedMatches = hosted.ok && sha256(Buffer.from(await hosted.arrayBuffer())) === prepared.metadata_hash;
        } catch { hostedMatches = false; }
      }
    } else {
      hostedMatches = true;
    }
    return { ...prepared, hostedMatches };
  });
  app.get("/.well-known/agent-card.json", async (_request, reply) => reply.type("application/json").send(runtime.cardBytes()));
  app.get("/.well-known/testnet-caller.json", async (_request, reply) => {
    const file = resolve("public/.well-known/testnet-caller.json");
    return existsSync(file) ? reply.type("application/json").send(readFileSync(file)) : reply.code(404).send({ error: "CALLER_CARD_NOT_FOUND" });
  });
  const dist = resolve("dist/web");
  if (existsSync(resolve(dist, "index.html"))) await app.register(fastifyStatic, { root: dist, wildcard: true });
  app.addHook("onClose", async () => runtime.close());
  await app.ready();
  return { app, scenarios };
}

async function main() {
  const runtime = createRuntime();
  const { app } = await buildGateway(runtime);
  await app.listen({ host: runtime.host, port: runtime.port });
  console.log(`VeriGate running at http://${runtime.host}:${runtime.port}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void app.close(); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "VeriGate startup failed");
    process.exitCode = 1;
  });
}
