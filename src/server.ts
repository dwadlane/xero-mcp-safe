import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { XeroClient } from "./client.js";
import * as t from "./tools.js";

const text = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const safe = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => {
  try {
    return text(await fn(a));
  } catch (e) {
    return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] };
  }
};

export interface ServerOptions {
  /** Registers the write tools. Off unless XERO_ALLOW_WRITES=1 (always on in demo mode, where nothing leaves the process). */
  allowWrites?: boolean;
  skip?: string[];
  extract?: t.ExtractContext;
  write?: t.WriteOptions;
}

export function buildServer(client: XeroClient, opts: ServerOptions = {}) {
  const server = new McpServer({ name: "xero-mcp-safe", version: "0.1.0" });
  const read = { readOnlyHint: true, openWorldHint: true };
  // Writes only ever create DRAFT documents, so they are not destructive. They are not read-only either.
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

  server.registerTool("overdue_invoices", {
    title: "Overdue invoices",
    description: "Unpaid customer invoices past their due date, most overdue first, with an ageing breakdown (1 to 30, 31 to 60, 61 to 90, over 90 days). Drafts, voided and paid invoices are never counted. Use for 'who owes us money?'",
    inputSchema: {},
    annotations: read,
  }, safe(() => t.overdueInvoices(client)));

  server.registerTool("chase_plan", {
    title: "Chase plan",
    description: "For every open customer invoice, decide one of four outcomes: Friendly reminder (7 to 20 days overdue), Firm reminder (21 to 40), Call the Owner (over 40, no email), or Skip (not due, too early, on the skip list, or a payment is pending). Each row says why in one line.",
    inputSchema: { skip: z.array(z.string()).optional().describe("Invoice numbers or IDs to leave alone, such as disputed ones") },
    annotations: read,
  }, safe(({ skip }) => t.chasePlan(client, { skip: [...(opts.skip ?? []), ...(skip ?? [])] })));

  server.registerTool("cash_summary", {
    title: "Cash summary",
    description: "What customers owe, money in and out over recent days, and what we owe suppliers. Money movement only: Xero's Accounting API gives no bank balance, so none is claimed.",
    inputSchema: { days: z.number().int().min(1).max(365).default(30) },
    annotations: read,
  }, safe(({ days }) => t.cashSummary(client, days)));

  server.registerTool("aged_receivables", {
    title: "Aged receivables",
    description: "Receivables by customer in ageing buckets (current, 1 to 30, 31 to 60, 61 to 90, over 90). With contact_id it returns Xero's own AgedReceivablesByContact report for that one contact.",
    inputSchema: { contact_id: z.string().optional().describe("Optional. Use Xero's report for this one contact instead of working it out across all customers") },
    annotations: read,
  }, safe((a) => t.agedReceivables(client, a)));

  server.registerTool("find_contacts", {
    title: "Find contacts",
    description: "Search Xero contacts by name or email. Returns the contact ID the write tools need.",
    inputSchema: { search: z.string().min(1) },
    annotations: read,
  }, safe(({ search }) => t.findContacts(client, search)));

  if (opts.allowWrites) {
    server.registerTool("invoice_from_job", {
      title: "Draft invoice from a job",
      description: "Turn a job description into a DRAFT sales invoice (ACCREC) with line items and 10% GST. Example: '3 hours labour at $120/hr, materials $450, call out fee $90'. Dry run by default: with confirm=false it returns the preview and creates nothing. With confirm=true it creates the invoice as DRAFT only. It is never approved or sent. Lines without a price are not charged.",
      inputSchema: {
        contact: z.string().optional().describe("Customer name to look up"),
        contact_id: z.string().optional().describe("Xero ContactID, if you already have it"),
        job_description: z.string().min(1),
        items: z.array(z.object({ description: z.string().min(1), quantity: z.number().positive(), unit_amount: z.number().min(0) })).optional().describe("Optional explicit lines. Overrides parsing of job_description"),
        amounts_include_gst: z.boolean().default(false),
        due_days: z.number().int().min(0).max(120).default(14),
        reference: z.string().max(255).optional(),
        confirm: z.boolean().default(false),
      },
      annotations: write,
    }, safe(({ confirm, ...input }) => t.invoiceFromJob(client, input, confirm, opts.write)));

    server.registerTool("bill_from_document", {
      title: "Draft bill from a supplier document",
      description: "Read the text of a supplier invoice (OCR style), extract the fields, check the GST maths in whole cents and propose a DRAFT supplier bill (ACCPAY). Deterministic parser by default; mode=claude is optional and sends the text to the Anthropic API. Dry run by default. If the GST does not add up, the supplier is unknown or the bill number already exists, it is blocked even with confirm=true. Created as DRAFT only, never approved.",
      inputSchema: {
        text: z.string().min(10).max(60_000),
        mode: z.enum(["deterministic", "claude"]).default("deterministic"),
        contact_id: z.string().optional().describe("Xero ContactID of the supplier, if the name on the document does not match"),
        confirm: z.boolean().default(false),
      },
      annotations: write,
    }, safe(({ confirm, ...input }) => t.billFromDocument(client, input, confirm, opts.extract, opts.write)));
  }

  return server;
}
