import { describe, expect, it, vi } from "vitest";
import { DemoClient } from "../src/demo.js";
import type { ListOpts, Resource, Row, XeroClient } from "../src/client.js";
import { addDays, isoDay, msDate, parseXeroDate } from "../src/dates.js";
import * as t from "../src/tools.js";

const c = new DemoClient();

/** Wrap the demo books and add rows, to test signals the stock demo does not carry. */
const withRows = (extra: Partial<Record<Resource, Row[]>>): XeroClient => ({
  async list(resource: Resource, opts?: ListOpts) {
    return [...(await c.list(resource, opts)), ...(extra[resource] ?? [])];
  },
  report: (n, p) => c.report(n, p),
  create: (r, b, o) => c.create(r, b, o),
});

describe("dates", () => {
  it("reads both Xero date formats", () => {
    expect(parseXeroDate("2026-11-27T00:00:00")).toBe("2026-11-27");
    expect(parseXeroDate("/Date(1796083200000+0000)/")).toBe("2026-12-01");
    expect(parseXeroDate(msDate("2026-02-03"))).toBe("2026-02-03");
    expect(parseXeroDate(undefined)).toBe("");
    expect(parseXeroDate("garbage")).toBe("");
  });
});

describe("overdue_invoices", () => {
  it("counts only authorised, unpaid ACCREC invoices, oldest first", async () => {
    const r = await t.overdueInvoices(c);
    expect(r.count).toBe(5);
    expect(r.total_overdue).toBe(480 + 5800 + 14000 + 8400 + 6200);
    expect(r.invoices.map((i) => i.number)).toEqual(["INV-0044", "INV-0045", "INV-0042", "INV-0048", "INV-0041"]);
    const numbers = r.invoices.map((i) => i.number);
    expect(numbers).not.toContain("INV-0049"); // draft
    expect(numbers).not.toContain("INV-0040"); // voided
    expect(numbers).not.toContain("INV-0046"); // paid
    expect(numbers).not.toContain("INV-0043"); // not due
  });

  it("buckets the ageing and writes the headline", async () => {
    const r = await t.overdueInvoices(c);
    expect(r.ageing.map((b) => b.count)).toEqual([2, 1, 1, 1]);
    expect(r.ageing.map((b) => b.amount)).toEqual([6680, 5800, 8400, 14000]);
    expect(r.headline).toBe("$34,880 overdue across 5 invoices, chase plan ready");
  });
});

describe("chase_plan", () => {
  it("produces all four outcomes from the stock demo books", async () => {
    const r = await t.chasePlan(c);
    const by = (o: string) => r.rows.filter((x) => x.outcome === o).map((x) => x.number);
    expect(by("Friendly reminder")).toEqual(["INV-0041"]);
    expect(by("Firm reminder")).toEqual(["INV-0042"]);
    expect(by("Call the Owner")).toEqual(["INV-0044", "INV-0045"]);
    expect(by("Skip").sort()).toEqual(["INV-0043", "INV-0047", "INV-0048"]);
    const preston = r.rows.find((x) => x.number === "INV-0048")!;
    expect(preston.skip_reason).toBe("payment_pending");
    expect(preston.reason).toMatch(/not matched yet/);
    expect(r.headline).toBe("4 invoices to chase: 1 friendly reminder, 1 firm reminder, 2 calls for the Owner. 3 skipped, 1 of them because a payment is pending.");
    expect(r.rows.every((x) => x.reason.length > 0)).toBe(true);
  });

  it("honours the skip list, matching by number or ID", async () => {
    const r = await t.chasePlan(c, { skip: ["INV-0044", "inv-42"] });
    expect(r.rows.find((x) => x.number === "INV-0044")!.skip_reason).toBe("on_skip_list");
    expect(r.rows.find((x) => x.number === "INV-0042")!.outcome).toBe("Skip");
  });

  it("pauses the chase when the customer logged a payment in the last 7 days", async () => {
    const today = isoDay(new Date());
    const paid = withRows({
      Payments: [{ PaymentID: "p-x", Date: msDate(addDays(today, -2)), Amount: 100, PaymentType: "ACCRECPAYMENT", Status: "AUTHORISED", Invoice: { Contact: { ContactID: "contact-harper", Name: "Harper Family" } } }],
    });
    const row = (await t.chasePlan(paid)).rows.find((x) => x.number === "INV-0041")!;
    expect(row.outcome).toBe("Skip");
    expect(row.skip_reason).toBe("payment_pending");
    expect(row.reason).toMatch(/logged a payment/);
  });

  it("ignores deleted payments and reconciled receipts", async () => {
    const today = isoDay(new Date());
    const noisy = withRows({
      Payments: [{ PaymentID: "p-d", Date: msDate(addDays(today, -1)), Amount: 1, PaymentType: "ACCRECPAYMENT", Status: "DELETED", Invoice: { Contact: { ContactID: "contact-harper", Name: "Harper Family" } } }],
      BankTransactions: [{ BankTransactionID: "b-r", Type: "RECEIVE", Status: "AUTHORISED", IsReconciled: true, Contact: { ContactID: "contact-harper", Name: "Harper Family" }, DateString: `${addDays(today, -1)}T00:00:00`, Total: 50 }],
    });
    expect((await t.chasePlan(noisy)).rows.find((x) => x.number === "INV-0041")!.outcome).toBe("Friendly reminder");
  });

  it("leaves invoices only a few days late alone", async () => {
    const today = isoDay(new Date());
    const early = withRows({
      Invoices: [{ InvoiceID: "i-e", InvoiceNumber: "INV-0099", Type: "ACCREC", Status: "AUTHORISED", Contact: { ContactID: "contact-x", Name: "Early Co" }, DateString: `${addDays(today, -20)}T00:00:00`, DueDateString: `${addDays(today, -3)}T00:00:00`, Total: 100, AmountDue: 100 }],
    });
    const row = (await t.chasePlan(early)).rows.find((x) => x.number === "INV-0099")!;
    expect(row.skip_reason).toBe("too_early");
    expect(row.reason).toMatch(/Only 3 days late/);
  });
});

describe("cash_summary", () => {
  it("reports movement and what is owed, without claiming a bank balance", async () => {
    const r = await t.cashSummary(c, 30);
    expect(r.customers_owe).toEqual({ total: 40500, overdue: 34880, not_yet_due: 5620 });
    expect(r.money_in).toEqual({ invoice_payments: 1250, other_receipts: 6200, total: 7450 });
    expect(r.money_out.bank_spend).toBe(2750);
    expect(r.net_movement).toBe(4700);
    expect(r.we_owe_suppliers).toEqual({ total: 5830, overdue: 1650 });
    expect(r.note).toMatch(/not a balance/);
    expect(JSON.stringify(r)).not.toMatch(/bank_balance/);
  });

  it("narrows the window", async () => {
    const r = await t.cashSummary(c, 5);
    expect(r.money_in.invoice_payments).toBe(0); // Dana paid 6 days ago
    expect(r.money_in.other_receipts).toBe(6200);
  });
});

describe("aged_receivables and find_contacts", () => {
  it("ages every customer from the Invoices endpoint", async () => {
    const r: any = await t.agedReceivables(c);
    expect(r.total).toBe(40500);
    expect(r.buckets).toEqual({ Current: 5620, "1 to 30": 6680, "31 to 60": 5800, "61 to 90": 8400, "Over 90": 14000 });
    expect(r.contacts[0]).toMatchObject({ contact: "Keilor Builders", total: 22400 });
  });

  it("uses Xero's AgedReceivablesByContact report when given a contact_id", async () => {
    const r: any = await t.agedReceivables(c, { contact_id: "contact-keilor" });
    expect(r.source).toBe("Reports/AgedReceivablesByContact");
    expect(r.columns).toContain("Due");
    expect(r.rows).toHaveLength(2);
    expect(r.totals[0].at(-1)).toBe("22400");
  });

  it("finds contacts by name or email", async () => {
    expect((await t.findContacts(c, "north")).map((x) => x.name).sort()).toEqual(["Northside Cafe", "Northside Carpentry"]);
    const [r] = await t.findContacts(c, "rexel-supplies");
    expect(r).toMatchObject({ name: "Rexel Electrical Supplies", is_supplier: true, is_customer: false });
  });
});

describe("invoice_from_job", () => {
  const input = { contact: "Greenvale Dental", job_description: "Replaced switchboard, 3 hours labour at $120/hr, materials $450 for cabling and breakers, call out fee $90" };

  it("parses a job description into priced lines and notes", () => {
    const p = t.parseJobDescription(input.job_description);
    expect(p.lines).toEqual([
      { description: "Labour", quantity: 3, unit_amount: 120 },
      { description: "Materials for cabling and breakers", quantity: 1, unit_amount: 450 },
      { description: "Call out fee", quantity: 1, unit_amount: 90 },
    ]);
    expect(p.notes).toEqual(["Replaced switchboard"]);
    expect(t.parseJobDescription("4 x downlights at $85 each; 2 power points @ $60").lines).toEqual([
      { description: "Downlights", quantity: 4, unit_amount: 85 },
      { description: "Power points", quantity: 2, unit_amount: 60 },
    ]);
    expect(t.parseJobDescription("fix the thing, tidy up").lines).toEqual([]);
  });

  it("is a dry run by default and creates nothing", async () => {
    const d = new DemoClient();
    const r: any = await t.invoiceFromJob(d, input);
    expect(r.created).toBe(false);
    expect(r.status).toMatch(/Dry run/);
    expect(r.totals).toEqual({ subtotal: 900, gst: 90, total: 990 });
    expect(d.created).toHaveLength(0);
  });

  it("sends a literal DRAFT ACCREC body on confirm, with GST codes and an idempotency key", async () => {
    const create = vi.fn(async () => ({ InvoiceID: "abc", InvoiceNumber: "INV-0051", Status: "DRAFT", Type: "ACCREC" }));
    const spy: XeroClient = { list: (r, o) => c.list(r, o), report: (n, p) => c.report(n, p), create };
    const r: any = await t.invoiceFromJob(spy, input, true, { salesAccountCode: "200" });
    expect(r.created).toBe(true);
    expect(r.xero_status).toBe("DRAFT");
    expect(r.link).toContain("AccountsReceivable");
    const [resource, body, o] = create.mock.calls[0] as unknown as [string, any, { idempotencyKey: string }];
    expect(resource).toBe("Invoices");
    expect(body.Type).toBe("ACCREC");
    expect(body.Status).toBe("DRAFT");
    expect(body.Status).not.toBe("AUTHORISED");
    expect(body.Contact).toEqual({ ContactID: "contact-greenvale" });
    expect(body.LineAmountTypes).toBe("Exclusive");
    expect(body.LineItems[0]).toEqual({ Description: "Labour", Quantity: 3, UnitAmount: 120, TaxType: "OUTPUT", AccountCode: "200" });
    expect(body.LineItems.at(-1)).toEqual({ Description: "Replaced switchboard" });
    expect(o.idempotencyKey).toMatch(/^xms-[0-9a-f]{40}$/);
  });

  it("warns loudly if Xero says the status is not DRAFT", async () => {
    const odd: XeroClient = { ...withRows({}), create: async () => ({ InvoiceID: "z", Status: "AUTHORISED" }) };
    const r: any = await t.invoiceFromJob(odd, input, true);
    expect(r.warning).toMatch(/not DRAFT/);
  });

  it("handles GST-inclusive amounts", async () => {
    const r: any = await t.invoiceFromJob(c, { contact: "Greenvale Dental", job_description: "Switchboard upgrade $1,100", amounts_include_gst: true });
    expect(r.totals).toEqual({ subtotal: 1000, gst: 100, total: 1100 });
    expect(r.request_preview.LineAmountTypes).toBe("Inclusive");
  });

  it("refuses to invent prices, and asks about ambiguous or unknown customers", async () => {
    expect((await t.invoiceFromJob(c, { contact: "Greenvale Dental", job_description: "fixed some wiring" }) as any).status).toMatch(/never invent prices/);
    const amb: any = await t.invoiceFromJob(c, { contact: "Northside", job_description: "call out $90" });
    expect(amb.status).toMatch(/More than one/);
    expect(amb.candidates).toHaveLength(2);
    expect((await t.invoiceFromJob(c, { contact: "Nobody Ltd", job_description: "call out $90" }) as any).status).toMatch(/never create contacts/);
  });

  it("makes no network call in demo mode, even on confirm", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    const d = new DemoClient();
    const r: any = await t.invoiceFromJob(d, input, true);
    expect(r.created).toBe(true);
    expect(d.created).toHaveLength(1);
    expect(d.created[0].Status).toBe("DRAFT");
    expect(f).not.toHaveBeenCalled();
    f.mockRestore();
  });
});
