/**
 * An info popover: a panel (role="tooltip") opened from an icon button on
 * hover, keyboard focus or tap, closed on leave, blur, Escape or a tap
 * outside. It is placed inside `container` (positioned), below the icon or
 * above it when there is no room below, and spans the container under 480 px.
 */
export interface Popover {
  readonly button: HTMLButtonElement;
  readonly panel: HTMLElement;
  open(): void;
  close(): void;
}

const NARROW = 480;
const GAP = 8;
const EDGE = 8;
const MAX_WIDTH = 320;
let current: Popover | undefined;

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && current) {
    current.close();
  }
});
document.addEventListener("pointerdown", (event) => {
  const target = event.target as Node | null;
  if (current && target && !current.button.contains(target) && !current.panel.contains(target)) current.close();
});
window.addEventListener("resize", () => current?.close());

export function popover(button: HTMLButtonElement, panel: HTMLElement, container: HTMLElement): Popover {
  let leaving: number | undefined;
  panel.setAttribute("role", "tooltip");
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-describedby", panel.id);

  const place = (): void => {
    const box = container.getBoundingClientRect();
    const icon = button.getBoundingClientRect();
    const narrow = window.innerWidth < NARROW;
    panel.dataset["narrow"] = String(narrow);
    const width = narrow ? box.width : Math.min(MAX_WIDTH, box.width, window.innerWidth - 2 * EDGE);
    panel.style.width = `${width}px`;
    let left = narrow ? 0 : icon.left - box.left - 12;
    left = Math.min(left, box.width - width, window.innerWidth - EDGE - width - box.left);
    left = Math.max(left, 0, EDGE - box.left);
    panel.style.left = `${left}px`;
    const height = panel.offsetHeight;
    const below = icon.bottom + GAP + height <= window.innerHeight - EDGE;
    const above = icon.top - GAP - height >= EDGE;
    const up = !below && above;
    panel.dataset["side"] = up ? "above" : "below";
    panel.style.top = `${up ? icon.top - box.top - GAP - height : icon.bottom - box.top + GAP}px`;
  };

  const self: Popover = {
    button,
    panel,
    open() {
      window.clearTimeout(leaving);
      if (current && current !== self) current.close();
      current = self;
      place();
      panel.dataset["open"] = "true";
      button.setAttribute("aria-expanded", "true");
    },
    close() {
      window.clearTimeout(leaving);
      delete panel.dataset["open"];
      button.setAttribute("aria-expanded", "false");
      if (current === self) current = undefined;
    },
  };
  const leave = () => {
    window.clearTimeout(leaving);
    leaving = window.setTimeout(() => self.close(), 120);
  };

  button.addEventListener("mouseenter", () => self.open());
  button.addEventListener("mouseleave", leave);
  panel.addEventListener("mouseenter", () => window.clearTimeout(leaving));
  panel.addEventListener("mouseleave", leave);
  button.addEventListener("focus", () => self.open());
  button.addEventListener("blur", (event) => {
    if (panel.contains(event.relatedTarget as Node | null)) return;
    self.close();
  });
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    event.preventDefault();
    self.open();
  });
  return self;
}
