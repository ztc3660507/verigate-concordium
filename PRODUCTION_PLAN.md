# VeriGate production plan

VeriGate’s first production customers are European AI platform teams that let agents invoke third-party tools or buy data. Their immediate needs are proving who controls a counterparty, releasing payment-gated results only after settlement, and reconstructing decisions during reviews or disputes. The 90-day pilot targets two design partners and one paid deployment.

## Days 1–30 · Mainnet readiness

| Work | Exit criterion |
| --- | --- |
| Separate chain configuration | Add an explicit network manifest with CAIP identifier, genesis, addresses and approved module versions. Pin [Mainnet CIS-8004 <10082,0>](https://ccdscan.io/?dcount=1&dentity=contract&dcontractAddressIndex=10082&dcontractAddressSubIndex=0) and [Mainnet CIS-8 <10081,0>](https://ccdscan.io/?dcount=1&dentity=contract&dcontractAddressIndex=10081&dcontractAddressSubIndex=0). Prove that cross-network tokens and receipts are rejected. |
| Verified ownership and key custody | Walk two partners through supported Mainnet identity issuance. Keep application and spend credentials in separate managed signing systems with rotation and approval limits. Register canary identities, verify both badges, and exercise transfer and revocation before traffic. |
| Upstream resilience | Run two independent gRPC providers plus an internally operated indexer. Check finalized heights and contract version drift. Apply timeouts and return a clear failure if authoritative state cannot be established. |
| Audit continuity | Move unique claims and decision writes to one transactional database. Deliver JSONL batches through a durable outbox. Sign periodic chain heads and store them in object-locked storage. Test crash recovery and checkpoint verification. |
| Review | Complete independent review of signature scope, memo binding, replay isolation, log ACLs, card fetch policy and wallet rotation. Close all critical and high severity findings. |

[Official Mainnet contract registry](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/index.html)

## Days 31–60 · Partner pilots

1. Integrate a European agent platform or tool marketplace with a paid API route. Include their first external agent in a shared-wallet transfer and revoked-badge drill.
2. Pilot with a regulated enterprise AI platform. Export evidence to the customer’s SIEM or storage. Map caller and recipient identifiers to customer-owned records where there is a documented need and access policy.
3. Fund one Mainnet sponsor account under a limited pilot balance. Authorize only pinned recipient and amount rules. Require sender signatures, cap fee exposure by tenant and day, and use a breaker that leaves the direct receipt path available.
4. Measure quote-to-settlement conversion, failure reasons, average sponsor fee, margin per settled request and support time per relayer incident. Publish dashboards for chain and gateway availability separately.
5. Execute 10,000 replay and concurrency checks against a staging state replica. Run one corruption drill, one sponsor outage drill and one Testnet-to-Mainnet misrouting drill.

## Days 61–90 · Limited Mainnet release

Run a two-week Mainnet canary with ten allowlisted agent pairs and daily spend caps. Give each partner separate signing policies and export permissions. Expand only after two weeks with zero double admissions, zero untracked admission decisions and the availability objectives below met. On violations, pause paid admissions, keep audit evidence available and reconcile finalized receipts and consumed claims before resuming.

### Sponsor economics

Protocol 10 moves the network fee to a co-signing account while the agent still authorizes and funds the transfer principal. The relayer prices fees from the SDK’s energy estimate, the chain’s microCCD-per-energy parameters and the confirmed fee in the final outcome. It reconciles sponsor debits by transaction hash. [Concordium Protocol Update 10](https://proposals.concordium.com/updates/P10.html)

| Commercial lever | Pilot hypothesis |
| --- | --- |
| Platform subscription | €499 per tenant per month includes policy management, exports and a sponsored-fee allowance. Validate pricing with the two design partners. |
| Sponsored overage | Charge the measured network cost plus a 20% buffer for exchange-rate movement and operations. Batch invoice small balances monthly. |
| Budget control | Reserve a maximum fee before co-signing. Apply per-tenant and daily limits and refill only after approval. Raise an alert below 48 hours of measured fee consumption. |
| Contribution margin | Subtract sponsor fees, compute, storage and support from subscription plus overage revenue. At 10,000 sponsored calls per month, every €0.01 in average fee adds €100 of monthly pass-through cost before the buffer. Set caps from measured Mainnet data. |

### Enterprise record-keeping

- Target tool marketplace operators, regulated enterprise AI platform teams and deployers that need to trace paid tool access. Offer evidence delivery into their SIEM and a repair workflow for suspended or transferred credentials.
- Map the decision event model and timestamps to the applicable high-risk system’s lifecycle logging, monitoring and incident investigation workflows. Determine logging scope, legal basis, data minimization and operator access with the customer.
- Define retention per deployment, including the obligations that apply to providers and deployers under Articles 19 and 26. Where those provisions apply, plan for at least six months unless another applicable rule changes the retention period.
- Make checkpoints independently readable, test deletion and legal-hold boundaries, version policies, and support exports with customer-held verification keys. Provide a data map, threat model and incident contacts before the pilot begins. [Regulation (EU) 2024/1689, Articles 12, 19 and 26](https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng)

### Pilot objectives

| Signal | Initial objective and response |
| --- | --- |
| Gateway availability | 99.9% monthly at the controlled API boundary. Record upstream chain incidents separately and fail closed during evidence outages. |
| Trust decision time | p95 under 3 seconds for a request with warm upstream connections and an already-finalized receipt. Measure payment finalization separately. |
| Audit integrity | 100% of admissions linked to decision evidence. Publish a signed checkpoint within five minutes. Alert immediately on any hash mismatch. |
| Settlement invariants | Zero duplicate tx, nonce or voucher admissions. Page the on-call operator on any duplicate accepted event or settlement reconciliation discrepancy. |
| Recovery | Database restore tested monthly. Target 30 minutes to restore service while retaining committed replay claims. Exercise operator escalation each quarter. |

### Open decisions at Mainnet cutover

Choose the production HTTPS host and a managed signer for the gate. Obtain partner approval for retention, sponsor budgets and the pricing currency. Verify fee quotes under Mainnet congestion and conduct the final policy and compliance review before lifting canary caps.
