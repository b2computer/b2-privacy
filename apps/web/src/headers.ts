/**
 * The headers every response of the site carries: written to `_headers` by
 * the build for the static files, and set by the feed's Pages Function
 * (Pages does not apply `_headers` to a Function's responses).
 *
 * `connect`: the exact sources the page may fetch from (the mainnet build
 * passes the site, its RPCs, the relay and the market makers). Without it,
 * localnet allows any loopback port and mainnet only the site itself (the
 * feed Function's JSON answers fetch nothing).
 */
export function siteHeaders(network: "localnet" | "mainnet-beta", connect?: readonly string[]): [string, string][] {
  const sources = connect ? connect.join(" ") : network === "mainnet-beta" ? "'self'" : "'self' https: wss: http://127.0.0.1:*";
  return [
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ["Cross-Origin-Embedder-Policy", "require-corp"],
    ["Content-Security-Policy", `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src 'self' data:; worker-src 'self' blob:; connect-src ${sources}; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`],
    ["Referrer-Policy", "no-referrer"],
    ["X-Content-Type-Options", "nosniff"],
  ];
}
