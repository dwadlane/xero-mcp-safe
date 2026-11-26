import { describe, expect, it, vi } from "vitest";
import { DemoClient } from "../src/demo.js";
import { DEFAULT_MODEL, extractWithClaude, parseDocDate, parseSupplierInvoice, validateGst } from "../src/extract.js";
import * as t from "../src/tools.js";

const EXCL = `Rexel Electrical Supplies
ABN 51 824 753 556
TAX INVOICE
Invoice No: SUP-7731
Invoice Date: 14/11/2026
Due Date: 14/12/2026

Description Qty Unit Price Amount
2.5mm TPS cable 100m 4 120.00 480.00
Downlight 10W LED 20 18.50 370.00
Subtotal $850.00
GST $85.00
Total $935.00
`;

const INCL = `Metro Cable Co
Tax Invoice
Invoice #: MC-2291
Date: 3 November 2026
Cable ties 1 55.00 55.00
Conduit 2 49.50 99.00
GST included $14.00
Total $154.00
`;

const BAD = EXCL.replace("GST $85.00", "GST $95.00").replace("Total $935.00", "Total $945.00");

describe("deterministic parser", () => {
  it("reads a GST-exclusive supplier invoice", () => {
    const e = parseSupplierInvoice(EXCL);
    expect(e).toMatchObject({ supplier: "Rexel Electrical Supplies", abn: "51 824 753 556", invoice_number: "SUP-7731", date: "2026-11-14", due_date: "2026-12-14", subtotal: 850, gst: 85, total: 935, amounts_include_gst: false });
    expect(e.lines).toEqual([
      { description: "2.5mm TPS cable 100m", quantity: 4, unit_amount: 120 },
      { description: "Downlight 10W LED", quantity: 20, unit_amount: 18.5 },
    ]);
  });

  it("detects a GST-inclusive document by the maths (GST is total divided by 11)", () => {
    const e = parseSupplierInvoice(INCL);
    expect(e.amounts_include_gst).toBe(true);
    expect(e.date).toBe("2026-11-03");
    const v = validateGst(e);
    expect(v.ok).toBe(true);
    expect(v.computed).toEqual({ subtotal: 140, gst: 14, total: 154 });
  });

  it("parses day-first dates in the formats suppliers use", () => {
    expect(parseDocDate("03/11/2026")).toBe("2026-11-03");
    expect(parseDocDate("3 Nov 2026")).toBe("2026-11-03");
    expect(parseDocDate("2026-11-03")).toBe("2026-11-03");
    expect(parseDocDate("31/02/2026")).toBeUndefined();
  });
});

describe("GST validation in whole cents", () => {
  it("passes a document that adds up", () => {
    const v = validateGst(parseSupplierInvoice(EXCL));
    expect(v.ok).toBe(true);
    expect(v.computed).toEqual({ subtotal: 850, gst: 85, total: 935 });
  });

  it("accepts a one cent rounding difference but not a real one", () => {
    const base = { supplier: "X", lines: [{ description: "a", quantity: 1, unit_amount: 100.05 }], amounts_include_gst: false };
    expect(validateGst({ ...base, subtotal: 100.05, gst: 10.01, total: 110.06 }).ok).toBe(true);
    expect(validateGst({ ...base, subtotal: 100.05, gst: 11.0, total: 111.05 }).ok).toBe(false);
  });

  it("flags GST that is not 10% and totals that do not add up", () => {
    const v = validateGst(parseSupplierInvoice(BAD));
    expect(v.ok).toBe(false);
    expect(v.issues.join(" ")).toMatch(/GST is printed as \$95\.00 but 10% works out to \$85\.00/);
  });

  it("recognises a document with no GST charged", () => {
    const v = validateGst({ supplier: "X", lines: [{ description: "Freight", quantity: 1, unit_amount: 50 }], subtotal: 50, gst: 0, total: 50, amounts_include_gst: false });
    expect(v.ok).toBe(true);
    expect(v.notes[0]).toMatch(/GST Free/);
  });

  it("refuses a document with no total or no GST line", () => {
    expect(validateGst({ supplier: "X", lines: [], amounts_include_gst: false }).ok).toBe(false);
  });
});

describe("bill_from_document", () => {
  const c = new DemoClient();

  it("is a dry run by default and proposes a DRAFT ACCPAY bill", async () => {
    const d = new DemoClient();
    const r: any = await t.billFromDocument(d, { text: EXCL });
    expect(r.created).toBe(false);
    expect(r.status).toMatch(/Dry run/);
    expect(r.request_preview).toMatchObject({ Type: "ACCPAY", Status: "DRAFT", InvoiceNumber: "SUP-7731", Date: "2026-11-14", DueDate: "2026-12-14", LineAmountTypes: "Exclusive" });
    expect(r.request_preview.Contact).toEqual({ ContactID: "contact-rexel" });
    expect(r.request_preview.LineItems[0]).toMatchObject({ TaxType: "INPUT", Quantity: 4, UnitAmount: 120 });
    expect(d.created).toHaveLength(0);
  });

  it("creates the draft on confirm, coding GST-inclusive lines as Inclusive", async () => {
    const d = new DemoClient();
    const r: any = await t.billFromDocument(d, { text: INCL }, true, {}, { billAccountCode: "300" });
    expect(r.created).toBe(true);
    expect(r.xero_status).toBe("DRAFT");
    expect(d.created[0]).toMatchObject({ Type: "ACCPAY", Status: "DRAFT", LineAmountTypes: "Inclusive" });
    expect(d.created[0].LineItems[0].AccountCode).toBe("300");
  });

  it("blocks a bill whose GST does not add up, even with confirm=true", async () => {
    const d = new DemoClient();
    const r: any = await t.billFromDocument(d, { text: BAD }, true);
    expect(r.created).toBe(false);
    expect(r.status).toMatch(/^Blocked: .*GST is printed/);
    expect(d.created).toHaveLength(0);
  });

  it("blocks unknown suppliers and never creates contacts", async () => {
    const r: any = await t.billFromDocument(c, { text: EXCL.replace("Rexel Electrical Supplies", "Mystery Wholesale Pty Ltd") }, true);
    expect(r.created).toBe(false);
    expect(r.status).toMatch(/never create contacts/);
  });

  it("blocks a bill number that already exists for that supplier", async () => {
    const r: any = await t.billFromDocument(c, { text: EXCL.replace("SUP-7731", "SUP-5001") }, true);
    expect(r.created).toBe(false);
    expect(r.status).toMatch(/already exists/);
  });
});

describe("optional Claude mode", () => {
  const reply = (obj: unknown) => new Response(JSON.stringify({ content: [{ type: "text", text: `Here you go:\n${JSON.stringify(obj)}` }] }));
  const good = { supplier: "Rexel Electrical Supplies", invoice_number: "SUP-8000", date: "2026-11-20", lines: [{ description: "Cable", quantity: 2, unit_amount: 100 }], subtotal: 200, gst: 20, total: 220 };

  it("falls back to claude-haiku-5-5 and sends the right request", async () => {
    const f = vi.fn().mockResolvedValue(reply(good));
    const e = await extractWithClaude("some invoice text here", { apiKey: "test-key-not-real", fetchImpl: f as unknown as typeof fetch });
    expect(DEFAULT_MODEL).toBe("claude-haiku-5-5");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(init.body).model).toBe("claude-haiku-5-5");
    expect(init.headers["x-api-key"]).toBe("test-key-not-real");
    expect(e.supplier).toBe("Rexel Electrical Supplies");
  });

  it("uses the model from the environment setting when given", async () => {
    const f = vi.fn().mockResolvedValue(reply(good));
    await extractWithClaude("x".repeat(20), { apiKey: "k", model: "claude-test-model", fetchImpl: f as unknown as typeof fetch });
    expect(JSON.parse(f.mock.calls[0][1].body).model).toBe("claude-test-model");
  });

  it("runs the result through the same GST check and the same dry run", async () => {
    const f = vi.fn().mockResolvedValue(reply(good));
    const r: any = await t.billFromDocument(new DemoClient(), { text: "ignored in claude mode", mode: "claude" }, false, { apiKey: "k", fetchImpl: f as unknown as typeof fetch });
    expect(r.mode).toBe("claude");
    expect(r.gst_check.ok).toBe(true);
    expect(r.request_preview.Status).toBe("DRAFT");

    const wrong = vi.fn().mockResolvedValue(reply({ ...good, gst: 25, total: 225 }));
    const blocked: any = await t.billFromDocument(new DemoClient(), { text: "ignored in claude mode", mode: "claude" }, true, { apiKey: "k", fetchImpl: wrong as unknown as typeof fetch });
    expect(blocked.created).toBe(false);
    expect(blocked.status).toMatch(/^Blocked/);
  });

  it("rejects output in the wrong shape and needs a key", async () => {
    const f = vi.fn().mockResolvedValue(reply({ supplier: "X", lines: "nope" }));
    await expect(extractWithClaude("some text here", { apiKey: "k", fetchImpl: f as unknown as typeof fetch })).rejects.toThrow(/wrong shape/);
    await expect(extractWithClaude("some text here", {})).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });
});

describe("parser edge cases", () => {
  it("does not read 'Invoice notes' as an invoice number, and leaves unknown fields out", () => {
    const e = parseSupplierInvoice("Acme Pty Ltd\nInvoice notes: thanks\nTotal $11.00");
    expect(e.invoice_number).toBeUndefined();
    expect(e.date).toBeUndefined();
    expect(e.total).toBe(11);
  });
});
