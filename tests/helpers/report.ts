import { writeFile } from "node:fs/promises";

export type Status = "pass" | "fail" | "blocked";

export interface SignatureRef {
  readonly label: string;
  readonly signature: string;
  readonly file?: string;
}

export interface TestRow {
  readonly id: string;
  readonly title: string;
  readonly expected: string;
  readonly actual: string;
  readonly status: Status;
  readonly signatures: readonly SignatureRef[];
  readonly leakage: string;
}

export interface TestOutcome {
  readonly actual: string;
  readonly signatures: readonly SignatureRef[];
  readonly leakage: string;
  readonly status?: Status;
}

/** Raised by a test that hit a STOP condition; recorded as `blocked`. */
export class Blocked extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Blocked";
  }
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", "<br>");

export interface ReportOptions {
  /** Relative path the evidence links point into, e.g. `evidence/m1`. */
  readonly evidenceLink: string;
  /** Markdown heading prefix for this section's own headings. */
  readonly heading: string;
}

export class Report {
  readonly #options: ReportOptions;
  readonly #rows = new Map<string, TestRow>();
  readonly #pending = new Map<string, Omit<TestRow, "actual" | "status" | "signatures" | "leakage">>();
  readonly #sections: { title: string; body: string }[] = [];
  readonly #environment: [string, string][] = [];
  readonly #notes: string[] = [];

  constructor(options: ReportOptions = { evidenceLink: "evidence", heading: "##" }) {
    this.#options = options;
  }

  plan(id: string, title: string, expected: string): void {
    this.#pending.set(id, { id, title, expected });
  }

  environment(key: string, value: string): void {
    this.#environment.push([key, value]);
  }

  note(text: string): void {
    this.#notes.push(text);
  }

  section(title: string, body: string): void {
    this.#sections.push({ title, body });
  }

  /** Runs one test body and records its row whatever happens. */
  async run(id: string, body: () => Promise<TestOutcome>): Promise<void> {
    const planned = this.#pending.get(id);
    if (!planned) throw new Error(`test ${id} was not planned`);
    try {
      const outcome = await body();
      this.#rows.set(id, { ...planned, ...outcome, status: outcome.status ?? "pass" });
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.#rows.set(id, {
        ...planned,
        actual: message.slice(0, 1500),
        status: error instanceof Blocked ? "blocked" : "fail",
        signatures: [],
        leakage: "n/a (test did not complete)",
      });
      throw error;
    }
  }

  get rows(): readonly TestRow[] {
    return [...this.#pending.keys()].map(
      (id) =>
        this.#rows.get(id) ?? {
          ...this.#pending.get(id)!,
          actual: "not run (an earlier step failed or the suite was interrupted)",
          status: "blocked" as const,
          signatures: [],
          leakage: "n/a",
        },
    );
  }

  async write(path: string, header: string): Promise<void> {
    const { evidenceLink, heading } = this.#options;
    const lines: string[] = [header, "", `${heading} Results`, ""];
    lines.push("| # | Test | Expected | Actual | Status | Signature | Public leakage |");
    lines.push("|---|------|----------|--------|--------|-----------|----------------|");
    for (const row of this.rows) {
      const signatures =
        row.signatures.length === 0
          ? "—"
          : row.signatures
              .map((ref) => {
                const text = `${ref.label}: \`${ref.signature.slice(0, 10)}…\``;
                return ref.file ? `[${text}](${evidenceLink}/${ref.file})` : text;
              })
              .join("<br>");
      lines.push(
        `| ${row.id} | ${cell(row.title)} | ${cell(row.expected)} | ${cell(row.actual)} | **${row.status}** | ${signatures} | ${cell(row.leakage)} |`,
      );
    }
    lines.push("", "Full signatures for every row are listed below and in each evidence file.", "");
    for (const row of this.rows) {
      if (row.signatures.length === 0) continue;
      lines.push(`- Test ${row.id}:`);
      for (const ref of row.signatures) {
        lines.push(`  - ${ref.label}: \`${ref.signature}\`${ref.file ? ` ([evidence](${evidenceLink}/${ref.file}))` : ""}`);
      }
    }
    if (this.#environment.length > 0) {
      lines.push("", `${heading} Environment`, "", "| Item | Value |", "|------|-------|");
      for (const [key, value] of this.#environment) lines.push(`| ${cell(key)} | ${cell(value)} |`);
    }
    for (const section of this.#sections) {
      lines.push("", `${heading} ${section.title}`, "", section.body.replace(/^### /gm, `${heading}# `).trimEnd());
    }
    if (this.#notes.length > 0) {
      lines.push("", `${heading} Interpretations and caveats`, "");
      for (const note of this.#notes) lines.push(`- ${note}`);
    }
    await writeFile(path, `${lines.join("\n")}\n`);
  }
}
