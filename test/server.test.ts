import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { DemoClient } from "../src/demo.js";
import { buildServer } from "../src/server.js";
import * as t from "../src/tools.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tools = (s: ReturnType<typeof buildServer>) => (s as any)._registeredTools as Record<string, { annotations?: Record<string, unknown> }>;

describe("tool registration gate and annotations", () => {
  const c = new DemoClient();

  it("registers write tools only when writes are allowed", () => {
    expect(Object.keys(tools(buildServer(c))).sort()).toEqual(["aged_receivables", "cash_summary", "chase_plan", "find_contacts", "overdue_invoices"]);
    const w = Object.keys(tools(buildServer(c, { allowWrites: true })));
    expect(w).toContain("invoice_from_job");
    expect(w).toContain("bill_from_document");
  });

  it("annotates reads as read-only and writes as non-read-only, non-destructive", () => {
    const all = tools(buildServer(c, { allowWrites: true }));
    for (const n of ["overdue_invoices", "chase_plan", "cash_summary", "aged_receivables", "find_contacts"]) {
      expect(all[n].annotations).toMatchObject({ readOnlyHint: true });
    }
    for (const n of ["invoice_from_job", "bill_from_document"]) {
      expect(all[n].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    }
  });

  it("has no status input on the write tools, so DRAFT cannot be overridden", () => {
    const all = tools(buildServer(c, { allowWrites: true })) as any;
    for (const n of ["invoice_from_job", "bill_from_document"]) {
      expect(Object.keys(all[n].inputSchema.shape)).not.toContain("status");
    }
  });
});

describe("README stays true to the tools", () => {
  it("leads with the headline the tool actually computes", async () => {
    const { headline } = await t.overdueInvoices(new DemoClient());
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain(`**${headline}.**`);
    expect(readFileSync(join(root, "docs/hero.svg"), "utf8")).toContain(headline.split(",")[0].replace(" overdue across 5 invoices", ""));
  });

  it("has no em or en dashes in the repo's text files", () => {
    for (const f of ["README.md", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md", "docs/hero.svg", "package.json"]) {
      expect(readFileSync(join(root, f), "utf8")).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
    }
  });
});

describe("stdio smoke test", () => {
  it("starts the real server on demo books and answers over MCP", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(root, "dist/index.js")],
      env: { XERO_DEMO: "1", PATH: process.env.PATH ?? "" },
      stderr: "pipe",
    });
    const client = new Client({ name: "smoke", version: "0.0.0" });
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map((x) => x.name);
      expect(names).toEqual(expect.arrayContaining(["overdue_invoices", "chase_plan", "cash_summary", "aged_receivables", "find_contacts", "invoice_from_job", "bill_from_document"]));

      const od: any = await client.callTool({ name: "overdue_invoices", arguments: {} });
      expect(JSON.parse(od.content[0].text).headline).toBe("$34,880 overdue across 5 invoices, chase plan ready");

      const dry: any = await client.callTool({ name: "invoice_from_job", arguments: { contact: "Greenvale Dental", job_description: "call out fee $90" } });
      const parsed = JSON.parse(dry.content[0].text);
      expect(parsed.created).toBe(false);
      expect(parsed.totals).toEqual({ subtotal: 90, gst: 9, total: 99 });
    } finally {
      await client.close();
    }
  }, 20_000);
});
