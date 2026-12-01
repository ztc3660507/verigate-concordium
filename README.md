# VeriGate

VeriGate checks a Concordium agent’s badge, current owner and request signature before releasing an HTTP response. Premium requests also need a finalized CCD payment. Each decision is recorded in a SHA-256 audit chain that operators can verify and export.

[Demo Video (46s)](https://youtu.be/5x_XxW_pXA0) · [8-Slide Pitch Deck (PDF)](docs/deck.pdf) · [Concordium Trusted Agents Hackathon](https://www.concordium.com/article/concordium-trusted-agents-hackathon-encode-club) · [Live VeriGate badge](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9TtRgLQUv2CJoL2Wd8?network=testnet) · [VeriGate mint on CCDScan](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=26892cfdae773099a96006fb294f671036ae898e5ce463626347fc9abe6c2a74)

## Quick start

### 1-Command Zero-Wallet Judge Verification

From a fresh clone, install dependencies once with `npm ci` using Node.js 24.21 or later in the 24.x series. With internet access, run:

```bash
npm run verify:testnet
```

The verifier reads Concordium Testnet gRPC v2 and the hosted registry. It checks the finalized mints, active badges and CIS-8 key owners for #1536–1537, the cleared wallet, revocation and card-hash mismatch for #1538–1540, and both 250,000 microCCD x402 transfers, including who paid each fee. Each row links to its finalized transaction on CCDScan. No wallet, `.env`, keys or faucet setup is needed.

For machine-readable output, run `npm run --silent verify:testnet -- --json`. Exit code 0 means all seven live checks passed.

### Run the local console

Use Node.js 24.21 or a later 24.x release. The tests include live Testnet reads and need internet access.

```bash
git clone https://github.com/ztc3660507/verigate-concordium
cd verigate-concordium
npm ci
npm test
npm run build
npm start
```

Open [the local console](http://127.0.0.1:4317). The Live inspector accepts any official Testnet token ID or canonical CIS-2 address and pages through the live indexer. Read-only inspections show which checks need a signed request or payment receipt. The Trust playground exercises the authorized local Testnet accounts and the Audit trail exports decision evidence.

On the provisioned workstation, `npm run cli -- demo-scenarios --with-sponsored` runs the complete live demo. For an independent checkout, provision fresh disposable accounts with the steps below and set `VERIGATE_DEMO=1` in a local `.env` before starting the server.

## Architecture

```mermaid
flowchart LR
    C["React console"] --> H["Fastify HTTP and A2A"]
    A["Caller agent"] -->|"Signed request and x402 receipt"| H
    M["MCP stdio tools"] --> G["Seven-layer gate"]
    L["CLI"] --> G
    H --> G
    G -->|"Badge, card, active owner and wallet"| R["Concordium hosted Registry MCP / REST"]
    R --> I["CIS-8004 12802.0 and CIS-8 12801.0"]
    G -->|"Finality, sender, recipient, amount and memo"| N["Testnet gRPC v2"]
    G -->|"Decision and unique claims"| S["SQLite"]
    S -->|"SHA-256 sequence"| J["JSONL audit ledger"]
    J --> X["JSON / CSV evidence"]
    G -->|"Signed service response or HTTP 402"| A
```

| Layer | Decision rule |
| --- | --- |
| 1. CIS-8004 lookup | Resolve a u64 ID or validate the address and contract with the SDK, then read the official registry. |
| 2. Revocation | Require the agent record and live active-state lookup to agree on `Active`. |
| 3. Agent Card | Check the hosted verifier’s raw-byte SHA-256 and HTTP status against the registry anchor. Require a matching Verified by Concordium badge on protected routes. |
| 4. CIS-8 | Verify Ed25519 or Ethereum EIP-191 secp256k1 signatures. The referenced CIS-8 key must resolve to the exact current CIS-8004 owner. |
| 5. Transfer hygiene | Check required external reference and native payment wallet fields. Recheck both parties’ registry state after payment verification. |
| 6. x402 | Bind a CCD challenge to the two agents, exact body, service URL, recipient, amount and expiry. Check the finalized receipt and CBOR challenge memo. Persist one-time claims. |
| 7. Decision evidence | Commit the decision and any replay claims in SQLite, synchronize the hash-chained JSONL record and return the index and hash. |

### Live infrastructure

| Interface | Testnet value |
| --- | --- |
| Hosted JSON-RPC 2.0 | [POST /mcp](https://agent-registry-mcp.concordium.com/mcp) with `network: "testnet"` for network-scoped calls |
| Hosted REST | [Badge check](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9TtRgLQUv2CJoL2Wd8?network=testnet), [badge JSON](https://agent-registry-mcp.concordium.com/v1/get-badge-json/JyP9TtRgLQUv2CJoL2Wd8?network=testnet), [Agent Card check](https://agent-registry-mcp.concordium.com/v1/verify-agent-card/JyP9TtRgLQUv2CJoL2Wd8?network=testnet) |
| CIS-8004 | [Testnet <12802,0>](https://testnet.ccdscan.io/?dcount=1&dentity=contract&dcontractAddressIndex=12802&dcontractAddressSubIndex=0) |
| CIS-8 | [Testnet <12801,0>](https://testnet.ccdscan.io/?dcount=1&dentity=contract&dcontractAddressIndex=12801&dcontractAddressSubIndex=0) |
| Native Node | TLS gRPC v2 at `grpc.testnet.concordium.com:20000` with the Testnet genesis hash pinned in `src/concordium/config.ts` |
| Explorer | [Testnet CCDScan](https://testnet.ccdscan.io/) |

The downloaded references are under `docs-ref/`. Registration, binding, mint, transfer and revocation evidence from this build is recorded in [verigate-testnet.json](docs-ref/verigate-testnet.json). Concordium documents the [hosted MCP tools](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/mcp-service.html), [Agent Card](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/agent-card.html) and [badge checks](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html).

## HTTP and x402

| Route | Purpose |
| --- | --- |
| `GET /.well-known/agent-card.json` | VeriGate’s ERC-8004 registration and A2A Agent Card |
| `GET /api/agent/provider` | Verify the service badge, current key and configured signing audience |
| `POST /api/agent/quote` | Mutual-badge quote with a signed service response |
| `POST /api/agent/premium-intel` | Mutual-badge registry integrity report, payable in native Testnet CCD |
| `GET /api/live/status`, `GET /api/live/agents?limit=12&offset=0` | Live finalized height and registry discovery |
| `GET /api/live/inspect/:id` | Live check evidence, owner and transaction links |
| `POST /a2a/v1/message:send` | A2A 1.0 HTTP+JSON inspection. Send a `ROLE_USER` message with a `data` part of `{"operation":"inspect","agent":"1536"}`. |
| `POST /api/simulate/scenario` | Loopback-only signed scenarios. JSON body `{"id":"verified","sponsored":true}` enables native fee sponsorship. |
| `GET /api/audit/ledger`, `GET /api/audit/export.json`, `GET /api/audit/export.csv` | Verified ledger view and complete export |
| `GET /api/setup/wallet` | Prepared transaction for the Wallet for Web console |

### Make a signed call

1. Fetch the service Agent Card and verify its badge through Concordium. Resolve the service’s `Cis8` reference and confirm that the key resolves to the same owner. The provider endpoint exposes the current key and expected audience.
2. Use `signRequest()` in `src/core/auth.ts` with the caller’s CIS-8 key and private material. Supply method `POST`, the exact protected path, gateway origin, and the SHA-256 of the actual request body bytes. Send the returned object as base64 JSON in `X-VERIGATE-AUTH`. An auth object carries the caller token, key, random nonce, expiry in Unix milliseconds and signature. The signed canonical JSON also includes the Testnet CAIP-2 identifier and a digest of the normalized payment proof.
3. The premium response starts with HTTP `402` and `PAYMENT-REQUIRED` in base64 JSON. Check service attestation, amount, payer, `payTo` and expiry before paying. Send exactly the quoted microCCD amount from the caller’s verified owner and attach the indicated native CCD CBOR memo. The default price is 250,000 microCCD or 0.25 CCD.
4. Once the payment finalizes, submit the same body with a fresh signed request. Sign with `payment: { kind: "transaction", nonce, txHash }` and put the same object in `X-PAYMENT` as base64 JSON. `PAYMENT-SIGNATURE` is also accepted. Successful settlement returns `PAYMENT-RESPONSE` with the finalized hash.
5. On HTTP 200 and 402, verify `X-VERIGATE-ATTESTATION` using `responseMessage()` and the independently verified service key. The signature covers the provider token, request nonce, gateway audience, path, HTTP status and SHA-256 of the raw response bytes. `src/demo/scenarios.ts` contains the complete challenge and receipt client.

The CCD paywall uses x402 v2 HTTP framing and VeriGate’s native CCD proof scheme. Clients need the Concordium transfer and memo handling described here. A Protocol 10 sponsor co-signs a transfer and pays its network fee. The caller funds the CCD principal. A signed voucher covers the complete challenge, voucher ID and transaction hash. The gate verifies the configured relayer signature and the final on-chain fee sponsor before accepting it. [x402 specification](https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md) · [Concordium sponsored transactions](https://docs.concordium.com/en/mainnet/learn/transactions/sponsored-transactions.html)

## CLI and MCP

```text
npm run cli -- inspect 1536
npm run cli -- list-testnet 12 0
npm run cli -- verify-agent JyP9TtRgLQUv2CJoL2Wd8
npm run cli -- demo-scenarios
npm run cli -- demo-scenarios --with-sponsored
npm run cli -- audit-verify
npm run cli -- audit-verify data/ledger.jsonl
npm run cli -- build-registration <owner> <https-card-uri> [token-id]
```

`inspect`, `list-testnet` and `verify-agent` accept `--json`. A read-only inspection reports pending signature and payment checks. Its verdict grants no access.

Run the compiled stdio entry directly so the client receives only JSON-RPC on standard output. Configure the process working directory as the project root and build before connecting.

```json
{
  "mcpServers": {
    "verigate": {
      "command": "D:/Codex/Tools/nodejs/node.exe",
      "args": [
        "--disable-warning=ExperimentalWarning",
        "--env-file-if-exists=D:/Antigravity/Projects/concordium-trust-gate/.env",
        "D:/Antigravity/Projects/concordium-trust-gate/dist/server/src/mcp/server.js"
      ],
      "cwd": "D:/Antigravity/Projects/concordium-trust-gate"
    }
  }
}
```

| MCP tool | Input |
| --- | --- |
| `verigate_inspect_agent` | `agent` as a token ID or address |
| `verigate_evaluate_trust` | `path`, exact `jsonBody`, `auth`, optional `payment`. Settling here consumes the receipt. |
| `verigate_create_x402_challenge` | Exact `jsonBody` and a premium-route `auth` signature |
| `verigate_verify_audit_chain` | Empty object |

Use `VERIGATE_STATE_DIR` to point the local HTTP and stdio processes at the same SQLite replay and decision state.

## Provision a new Testnet pair

```text
npm run testnet:setup -- probe
npm run testnet:setup -- provision
npm run testnet:setup -- register --publish-demo-cards
```

1. The helper loads wallet-proxy identity provider #0 and verifies the Testnet genesis. It generates a disposable HD seed under `keys/`.
2. It constructs a V1 identity request with the SDK, starts the official Testnet issuer flow, submits the Testnet verifier’s sample attribute form and retrieves the resulting identity object. It deploys two account credentials with no revealed attributes.
3. It requests a faucet drop with `PUT /v0/testnetGTUDrop/{account}`, verifies finality and funds the peer. This run observed a 20,000 test CCD faucet receipt. Funding is on Testnet.
4. It signs the hosted CIS-8 canonical bytes, submits the binding and mints each agent from its corresponding account. It publishes the Agent Cards, pins their served-byte SHA-256 hashes, and checks both hosted badges. It also creates three Testnet probe tokens for transfer, revocation and a mismatched card anchor.
5. `--publish-demo-cards` uses an authenticated `gh` CLI to create unlisted Gists whose revision-pinned raw URLs are publicly readable. With your own HTTPS hosting, run `register` to materialize the local cards, publish the bytes and rerun with `VERIGATE_PROVIDER_CARD_URI` and `VERIGATE_CALLER_CARD_URI`. The script records finalized progress to resume a partial run.

[Concordium wallet setup](https://docs.concordium.com/en/mainnet/tutorials/setup-env.html) · [Wallet-proxy API](https://github.com/Concordium/concordium-wallet-proxy) · [Test identity verifier source](https://github.com/Concordium/concordium-base/tree/main/identity-provider-service)

VeriGate’s disposable Testnet NFT is already minted. Browser signing is available for a team-owned wallet. Select Testnet in Concordium Wallet for Web and create an account with Concordium testnet IP. Run `build-registration` with the owner account and public HTTPS card URI. The command produces `data/wallet-registration.json` and the exact card bytes in `data/registration-agent-card.json`. The Wallet setup panel requests a wallet approval for the prepared transaction. Run the command again after CIS-8 binding to prepare the mint. After mint finality, use the new token ID and publish the final card at its HTTPS URI before signing `setAgentURI`. The panel checks the served hash and verifies the wallet’s Testnet genesis before requesting approval.

## Audit, privacy and deployment

- The ledger keeps public token and account coordinates, card digest, CIS-8 result, verified payment hash, decision reasons, policy version and UTC timestamp. Identity documents, identity attributes, secrets, raw request bodies and signatures are excluded. Public identifiers may be pseudonymous data.
- SHA-256 secures canonical, newline-delimited records. Comparing the exported head and record count to a checkpoint detects truncation. Independent checkpoints and retention controls are planned for production.
- The durable replay scope is the shared state directory. Run all workers that share a gateway audience against the same state. The local bootstrap uses one SQLite database and a JSONL mirror. If the mirror can’t be committed, the response fails closed and a committed receipt remains consumed.
- The gateway binds to loopback by default. Use `VERIGATE_ADMIN_TOKEN` for audit and wallet endpoints when exposing the API and keep the spend-enabled playground local. On a public deployment, terminate TLS and use the corresponding HTTPS `VERIGATE_PUBLIC_ORIGIN`.
- `npm run build` creates `dist/web` with bundled fonts and Agent Cards. Serve it through the gateway or from a static host. For a separate origin, set `VITE_VERIGATE_API_URL` at build time and `VERIGATE_WEB_ORIGIN` on the API. Live checks and exports require the API.
- The Article 12 export provides decision evidence to a deployer’s logging process. Testnet identities demonstrate the protocol flow. The production controls and legally scoped retention plan are in [PRODUCTION_PLAN.md](PRODUCTION_PLAN.md). [Regulation (EU) 2024/1689](https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng)
