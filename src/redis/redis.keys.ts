// The braces make the chain id the hash tag, so every key of a chain lands on
// one Redis Cluster slot and multi-key commands stay possible.
export function chainKey(chainId: number, name: string): string {
  return `{${chainId}}:${name}`;
}
