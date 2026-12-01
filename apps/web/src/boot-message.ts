/** What the page shows when the engine could not start: the reason, and whether Retry is offered (always). */
export function startFailure(ready: { readonly file?: string; readonly reason: string }): { text: string; retry: true } {
  const text =
    ready.reason === "mismatch" && ready.file
      ? `B2 cannot start: ${ready.file} is not the file this version of B2 expects. It was not used. Retry; if this stays, do not use this copy of B2.`
      : ready.file
        ? `B2 cannot start: ${ready.file} could not be downloaded. Check your connection and retry.`
        : "B2 cannot start in this browser. Retry, or reload the page.";
  return { text, retry: true };
}
