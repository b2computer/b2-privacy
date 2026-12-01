export interface FeeRates {
  readonly total: string;
  readonly b2: string;
  readonly mm: string;
}

interface HowBridge {
  mmRates?(): Promise<FeeRates | null>;
}

const FALLBACK_FEES = "Fees are shown before you confirm.";

export const feeParagraph = (rates: FeeRates) =>
  `${rates.total}% per private transfer: ${rates.b2}% protocol fee and ${rates.mm}% market maker spread. Small transfers pay a minimum per part. Network fees are included. Transfers between B2 addresses are free. Withdrawing from a B2 wallet to a public address costs ${rates.b2}%.`;

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)!;

export function attachHowItWorks(
  b2: HowBridge,
  showScreen: (screen: "how-it-works") => void,
  goSendPrivately: () => void,
  goOpenWallet: () => void,
): {
  isRoute(): boolean;
  open(pushHistory?: boolean): void;
  refreshFees(): Promise<void>;
} {
  const root = el("screen-how-it-works");
  const feesNode = el("how-fees");
  let observer: IntersectionObserver | undefined;

  function revealSections(): void {
    const sections = [...root.querySelectorAll<HTMLElement>(".how-section")];
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    observer?.disconnect();
    if (reduced || typeof IntersectionObserver === "undefined") {
      for (const section of sections) section.dataset["seen"] = "true";
      return;
    }
    for (const section of sections) delete section.dataset["seen"];
    // Reveal the hero immediately so the top of the page is never blank before the observer fires.
    if (sections[0]) sections[0].dataset["seen"] = "true";
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            (entry.target as HTMLElement).dataset["seen"] = "true";
            observer?.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.08, rootMargin: "0px 0px -24px 0px" },
    );
    for (const section of sections.slice(1)) observer.observe(section);
  }

  async function refreshFees(): Promise<void> {
    if (!b2.mmRates) {
      feesNode.textContent = FALLBACK_FEES;
      return;
    }
    const rates = await b2.mmRates().catch(() => null);
    feesNode.textContent = rates ? feeParagraph(rates) : FALLBACK_FEES;
  }

  function leaveRoute(): void {
    if (location.protocol.startsWith("http") && location.pathname.replace(/\/+$/, "") === "/how-it-works") {
      history.pushState(null, "", "/");
    }
  }

  function open(pushHistory = true): void {
    if (pushHistory && location.protocol.startsWith("http") && location.pathname.replace(/\/+$/, "") !== "/how-it-works") {
      history.pushState(null, "", "/how-it-works");
    }
    showScreen("how-it-works");
    revealSections();
    void refreshFees();
  }

  for (const id of ["how-top-send", "how-bottom-send"]) {
    el(id).addEventListener("click", () => {
      leaveRoute();
      goSendPrivately();
    });
  }
  el("how-open-wallet").addEventListener("click", () => {
    leaveRoute();
    goOpenWallet();
  });
  for (const id of ["sp-how-it-works", "nav-how"]) {
    const trigger = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    trigger?.addEventListener("click", () => open(true));
  }

  window.addEventListener("popstate", () => {
    if (location.pathname.replace(/\/+$/, "") === "/how-it-works") open(false);
    else if (!root.hidden) goSendPrivately();
  });

  feesNode.textContent = FALLBACK_FEES;

  return {
    isRoute: () => location.pathname.replace(/\/+$/, "") === "/how-it-works",
    open,
    refreshFees,
  };
}
