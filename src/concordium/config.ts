export const REGISTRY_MCP = "https://agent-registry-mcp.concordium.com/mcp";
export const REGISTRY_REST = "https://agent-registry-mcp.concordium.com";
export const TESTNET_NODE = "https://grpc.testnet.concordium.com:20000";
export const TESTNET_GENESIS = "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796";
export const TESTNET_CAIP = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
export const WALLET_PROXY = "https://wallet-proxy.testnet.concordium.com";
export const EXPLORER = "https://testnet.ccdscan.io/";
export const AGENT_REGISTRY = { index: 12802, subindex: 0 } as const;
export const KEY_REGISTRY = { index: 12801, subindex: 0 } as const;

export function explorerTransaction(hash: string) {
  return explorer("transaction", { dhash: hash });
}

export function explorerAccount(account: string) {
  return explorer("account", { daddress: account });
}

export function explorerContract(contract: { index: number; subindex: number } = AGENT_REGISTRY) {
  return explorer("contract", {
    dcontractAddressIndex: String(contract.index), dcontractAddressSubIndex: String(contract.subindex),
  });
}

function explorer(entity: string, params: Record<string, string>) {
  return EXPLORER + "?" + new URLSearchParams({ dcount: "1", dentity: entity, ...params });
}
