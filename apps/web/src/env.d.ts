// Modules the bundler supplies (vite.config.ts): the vault helper built as
// WebAssembly for this build's network, and assets imported as URLs.
declare module "@b2-vault-wasm/vault_prover_wasm.js" {
  export default function init(options: { module_or_path: string | URL | Uint8Array | WebAssembly.Module }): Promise<unknown>;
  export function call(request: Uint8Array): Uint8Array;
  export function loadCircuit(name: string, xbc: Uint8Array, pk: Uint8Array, vk: Uint8Array): void;
  export function memoryBytes(): number;
}

declare module "*?url" {
  const url: string;
  export default url;
}

declare module "*.css";
