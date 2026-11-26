import { addDays, isoDay, msDate } from "./dates.js";
import type { ListOpts, Resource, Row, XeroClient } from "./client.js";

/**
 * Fictional books for Bright Spark Electrical, Melbourne. Dates are relative to today so the ageing always has something to show.
 * Invoice dates carry both Xero formats on purpose: customer invoices have ISO strings, bills only the legacy /Date()/ form.
 */
export function demoData(today = isoDay(new Date())): Record<Resource, Row[]> {
  const day = (offset: number) => addDays(today, offset);
  const iso = (d: string) => `${d}T00:00:00`;

  const contact = (key: string, name: string, kind: "customer" | "supplier", email?: string) => ({
    ContactID: `contact-${key}`, Name: name, EmailAddress: email, ContactStatus: "ACTIVE",
    IsCustomer: kind === "customer", IsSupplier: kind === "supplier",
  });
  const contacts = [
    contact("harper", "Harper Family", "customer", "accounts@harperfamily.example"),
    contact("northside", "Northside Cafe", "customer", "owner@northsidecafe.example"),
    contact("northside-carp", "Northside Carpentry", "customer", "jobs@northsidecarpentry.example"),
    contact("keilor", "Keilor Builders", "customer", "accounts@keilorbuilders.example"),
    contact("dana", "Dana Whitfield", "customer", "dana@whitfield.example"),
    contact("greenvale", "Greenvale Dental", "customer", "admin@greenvaledental.example"),
    contact("preston", "Preston Property Group", "customer", "ap@prestonproperty.example"),
    contact("rexel", "Rexel Electrical Supplies", "supplier", "orders@rexel-supplies.example"),
    contact("metro", "Metro Cable Co", "supplier", "billing@metrocable.example"),
  ];
  const nameOf = (key: string) => contacts.find((c) => c.ContactID === `contact-${key}`)!.Name;

  const sale = (n: number, key: string, issued: number, total: number, due: number, status: string) => ({
    InvoiceID: `inv-${n}`, InvoiceNumber: `INV-${String(n).padStart(4, "0")}`, Type: "ACCREC", Status: status,
    Contact: { ContactID: `contact-${key}`, Name: nameOf(key) },
    Date: msDate(day(issued)), DateString: iso(day(issued)),
    DueDate: msDate(day(issued + 14)), DueDateString: iso(day(issued + 14)),
    SubTotal: total / 1.1, TotalTax: total - total / 1.1, Total: total,
    AmountDue: due, AmountPaid: status === "PAID" ? total : total - due, CurrencyCode: "AUD",
  });
  const bill = (n: number, key: string, issued: number, dueIn: number, total: number) => ({
    InvoiceID: `bill-${n}`, InvoiceNumber: `SUP-${5000 + n}`, Type: "ACCPAY", Status: "AUTHORISED",
    Contact: { ContactID: `contact-${key}`, Name: nameOf(key) },
    Date: msDate(day(issued)), DueDate: msDate(day(dueIn)),
    Total: total, AmountDue: total, AmountPaid: 0, CurrencyCode: "AUD",
  });

  const invoices = [
    sale(41, "harper", -28, 480, 480, "AUTHORISED"),        // 14 days overdue: friendly reminder
    sale(42, "northside", -50, 5800, 5800, "AUTHORISED"),   // 36 days overdue: firm reminder
    sale(43, "northside", -10, 1720, 1720, "AUTHORISED"),   // not due yet
    sale(44, "keilor", -110, 14000, 14000, "AUTHORISED"),   // 96 days overdue: call the Owner
    sale(45, "keilor", -78, 8400, 8400, "AUTHORISED"),      // 64 days overdue: call the Owner
    sale(46, "dana", -30, 1250, 0, "PAID"),
    sale(47, "greenvale", -5, 3900, 3900, "AUTHORISED"),    // not due yet
    sale(48, "preston", -43, 6200, 6200, "AUTHORISED"),     // 29 days overdue, but money landed 3 days ago: skip, payment pending
    sale(49, "harper", -1, 2100, 2100, "DRAFT"),            // draft, must never count as owed
    sale(50, "harper", -60, 920, 0, "PAID"),
    sale(40, "northside", -45, 350, 350, "VOIDED"),         // voided, must never count as owed
    bill(1, "rexel", -20, 5, 4180),
    bill(2, "metro", -40, -10, 1650),
  ];

  const payment = (n: number, key: string, ago: number, amount: number, invN: number) => ({
    PaymentID: `pay-${n}`, Date: msDate(day(-ago)), Amount: amount, PaymentType: "ACCRECPAYMENT", Status: "AUTHORISED",
    Invoice: { InvoiceID: `inv-${invN}`, InvoiceNumber: `INV-${String(invN).padStart(4, "0")}`, Contact: { ContactID: `contact-${key}`, Name: nameOf(key) } },
  });
  const payments = [payment(1, "dana", 6, 1250, 46), payment(2, "harper", 40, 920, 50)];

  const bank = (n: number, type: "RECEIVE" | "SPEND", key: string, ago: number, total: number, reconciled: boolean) => ({
    BankTransactionID: `bank-${n}`, Type: type, Status: "AUTHORISED", IsReconciled: reconciled,
    Contact: { ContactID: `contact-${key}`, Name: nameOf(key) },
    Date: msDate(day(-ago)), DateString: iso(day(-ago)), Total: total,
  });
  const bankTransactions = [
    bank(1, "RECEIVE", "preston", 3, 6200, false),  // money in, not yet matched to their invoice
    bank(2, "SPEND", "rexel", 8, 2340, true),
    bank(3, "SPEND", "metro", 12, 410, true),
  ];

  return { Invoices: invoices, Contacts: contacts, Payments: payments, BankTransactions: bankTransactions };
}

export class DemoClient implements XeroClient {
  private readonly data: Record<Resource, Row[]>;
  /** Drafts "created" in demo mode. They live in memory only and nothing leaves the process. */
  readonly created: Row[] = [];

  constructor(private readonly today = isoDay(new Date())) {
    this.data = demoData(today);
  }

  /** The demo ignores `where` on purpose: the tools filter again themselves, as they must against a real org. */
  async list(resource: Resource, opts: ListOpts = {}): Promise<Row[]> {
    const rows = [...(this.data[resource] ?? [])];
    const q = opts.searchTerm?.toLowerCase();
    return q ? rows.filter((r) => `${r.Name ?? ""} ${r.EmailAddress ?? ""}`.toLowerCase().includes(q)) : rows;
  }

  async report(_name: "AgedReceivablesByContact", params: Record<string, string>): Promise<Row> {
    const id = params.contactID;
    const cell = (v: unknown) => ({ Value: String(v) });
    const mine = this.data.Invoices.filter((i) => i.Contact.ContactID === id && i.Type === "ACCREC" && i.Status === "AUTHORISED" && i.AmountDue > 0);
    const age = (i: Row) => Math.max(0, Math.round((Date.parse(`${this.today}T00:00:00Z`) - Date.parse(i.DueDateString.slice(0, 10) + "T00:00:00Z")) / 86_400_000));
    const rows = mine.map((i) => ({
      RowType: "Row",
      Cells: [cell(i.DateString.slice(0, 10)), cell(i.InvoiceNumber), cell(i.DueDateString.slice(0, 10)), cell(age(i)), cell(i.Total), cell(i.AmountPaid), cell(0), cell(i.AmountDue)],
    }));
    const total = mine.reduce((s, i) => s + i.AmountDue, 0);
    return {
      Reports: [{
        ReportName: "Aged Receivables By Contact",
        Rows: [
          { RowType: "Header", Cells: ["Date", "Reference", "Due Date", "Age", "Total", "Paid", "Credited", "Due"].map(cell) },
          { RowType: "Section", Rows: [...rows, { RowType: "SummaryRow", Cells: ["Total", "", "", "", "", "", "", total].map(cell) }] },
        ],
      }],
    };
  }

  async create(_resource: "Invoices", body: Row): Promise<Row> {
    const n = this.created.length + 1;
    const row = {
      InvoiceID: `demo-draft-${n}`,
      InvoiceNumber: body.Type === "ACCPAY" ? (body.InvoiceNumber ?? `DEMO-BILL-${n}`) : `DEMO-INV-${n}`,
      Type: body.Type,
      Status: body.Status,
    };
    this.created.push({ ...body, ...row });
    return row;
  }
}
