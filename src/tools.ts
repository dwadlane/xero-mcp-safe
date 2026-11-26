import { createHash } from "node:crypto";
import type { Row, XeroClient } from "./client.js";
import { addDays, daysBetween, isoDay, parseXeroDate, xeroDateTime } from "./dates.js";
import {
  cents, dollars, extractWithClaude, parseSupplierInvoice, validateGst,
  type ClaudeConfig, type Extracted,
} from "./extract.js";

const num = (v: unknown) => Number(v ?? 0) || 0;
const money = (n: number) => `$${Math.round(n).toLocaleString("en-AU")}`;
const sumC = <T,>(rows: T[], f: (r: T) => number) => dollars(rows.reduce((s, r) => s + cents(f(r)), 0));
const plural = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
const dateOf = (r: Row, field: string) => parseXeroDate(r[`${field}String`]) || parseXeroDate(r[field]);

// ---------- Receivables ----------

function invoiceView(i: Row, today: string) {
  const due = dateOf(i, "DueDate") || dateOf(i, "Date");
  const amountDue = num(i.AmountDue);
  return {
    id: String(i.InvoiceID ?? ""),
    number: String(i.InvoiceNumber ?? ""),
    contact_id: String(i.Contact?.ContactID ?? ""),
    contact: String(i.Contact?.Name ?? "Unknown"),
    issued: dateOf(i, "Date"),
    due,
    total: num(i.Total),
    amount_due: amountDue,
    days_overdue: amountDue > 0 ? Math.max(0, daysBetween(due, today)) : 0,
  };
}
type InvoiceView = ReturnType<typeof invoiceView>;

/** Money customers still owe. Only ACCREC invoices that are AUTHORISED with something due: never drafts, voids or paid. */
async function openReceivables(c: XeroClient, today: string): Promise<InvoiceView[]> {
  const rows = await c.list("Invoices", { where: 'Type=="ACCREC" AND Status=="AUTHORISED"', order: "DueDate" });
  return rows.filter((i) => i.Type === "ACCREC" && i.Status === "AUTHORISED" && num(i.AmountDue) > 0).map((i) => invoiceView(i, today));
}

const BUCKETS = [
  ["1 to 30 days", 1, 30],
  ["31 to 60 days", 31, 60],
  ["61 to 90 days", 61, 90],
  ["Over 90 days", 91, Infinity],
] as const;

export async function overdueInvoices(c: XeroClient, now = new Date()) {
  const today = isoDay(now);
  const late = (await openReceivables(c, today)).filter((i) => i.days_overdue > 0).sort((a, b) => b.days_overdue - a.days_overdue);
  const total = sumC(late, (i) => i.amount_due);
  return {
    count: late.length,
    total_overdue: total,
    headline: late.length ? `${money(total)} overdue across ${plural(late.length, "invoice", "invoices")}, chase plan ready` : "Nothing overdue",
    oldest: late[0] ? `${late[0].contact}, ${late[0].number}, ${late[0].days_overdue} days late` : null,
    ageing: BUCKETS.map(([bucket, lo, hi]) => {
      const inB = late.filter((i) => i.days_overdue >= lo && i.days_overdue <= hi);
      return { bucket, count: inB.length, amount: sumC(inB, (i) => i.amount_due) };
    }),
    invoices: late,
  };
}

const AGED = [["Current", -Infinity, 0], ["1 to 30", 1, 30], ["31 to 60", 31, 60], ["61 to 90", 61, 90], ["Over 90", 91, Infinity]] as const;

/**
 * Ageing by customer. By default we work it out from the Invoices endpoint for every customer at once.
 * Xero's AgedReceivablesByContact report needs one contactID per call, so it is used only when you pass contact_id.
 */
export async function agedReceivables(c: XeroClient, opts: { contact_id?: string } = {}, now = new Date()) {
  const today = isoDay(now);
  if (opts.contact_id) {
    const rep = (await c.report("AgedReceivablesByContact", { contactID: opts.contact_id, date: today })).Reports?.[0];
    const rows: Row[] = rep?.Rows ?? [];
    const val = (r: Row) => (r.Cells ?? []).map((x: Row) => x.Value ?? "");
    const header = rows.find((r) => r.RowType === "Header");
    const sections = rows.filter((r) => r.RowType === "Section").flatMap((r) => r.Rows ?? []);
    return {
      source: "Reports/AgedReceivablesByContact",
      contact_id: opts.contact_id,
      columns: header ? val(header) : [],
      rows: sections.filter((r) => r.RowType === "Row").map(val),
      totals: sections.filter((r) => r.RowType === "SummaryRow").map(val),
    };
  }
  const open = await openReceivables(c, today);
  const byContact = new Map<string, InvoiceView[]>();
  for (const i of open) byContact.set(i.contact, [...(byContact.get(i.contact) ?? []), i]);
  const bucketise = (list: InvoiceView[]) =>
    Object.fromEntries(AGED.map(([label, lo, hi]) => [label, sumC(list.filter((i) => i.days_overdue >= Math.max(lo, 0) && i.days_overdue <= hi && (label !== "Current" || i.days_overdue === 0)), (i) => i.amount_due)]));
  const contacts = [...byContact.entries()]
    .map(([contact, list]) => ({ contact, total: sumC(list, (i) => i.amount_due), buckets: bucketise(list), invoices: list.length }))
    .sort((a, b) => b.total - a.total);
  return {
    source: "Invoices (worked out across every customer)",
    as_of: today,
    total: sumC(open, (i) => i.amount_due),
    buckets: bucketise(open),
    contacts,
  };
}

// ---------- Chasing ----------

export type Outcome = "Friendly reminder" | "Firm reminder" | "Call the Owner" | "Skip";
export type SkipReason = "payment_pending" | "not_due" | "too_early" | "on_skip_list";

export interface ChaseOptions {
  /** Invoice numbers or IDs to leave alone, such as a disputed invoice. */
  skip?: string[];
  /** A payment logged within this many days counts as pending. Default 7. */
  recentPaymentDays?: number;
  /** An unreconciled RECEIVE bank transaction within this many days counts as pending. Default 14. */
  unreconciledReceiptDays?: number;
}

const stageFor = (d: number): Outcome | null => (d >= 41 ? "Call the Owner" : d >= 21 ? "Firm reminder" : d >= 7 ? "Friendly reminder" : null);

/**
 * A payment is pending when the customer has logged a payment in the last few days, or money from them has landed in the bank
 * (a RECEIVE bank transaction) and is not reconciled yet. Chasing that customer would be rude and wrong.
 */
async function pendingPaymentContacts(c: XeroClient, today: string, opts: ChaseOptions) {
  const payDays = opts.recentPaymentDays ?? 7;
  const bankDays = opts.unreconciledReceiptDays ?? 14;
  const paySince = addDays(today, -payDays);
  const bankSince = addDays(today, -bankDays);
  const [payments, bank] = await Promise.all([
    c.list("Payments", { where: `PaymentType=="ACCRECPAYMENT" AND Date>=${xeroDateTime(paySince)}` }),
    c.list("BankTransactions", { where: `Type=="RECEIVE" AND Status=="AUTHORISED" AND Date>=${xeroDateTime(bankSince)}` }),
  ]);
  const pending = new Map<string, string>();
  for (const p of payments) {
    if (p.Status === "DELETED" || p.PaymentType !== "ACCRECPAYMENT" || dateOf(p, "Date") < paySince) continue;
    const ct = p.Invoice?.Contact ?? p.Contact;
    for (const k of [ct?.ContactID, ct?.Name]) if (k) pending.set(String(k), `${ct?.Name ?? "This customer"} logged a payment in the last ${payDays} days.`);
  }
  for (const b of bank) {
    if (b.Type !== "RECEIVE" || b.Status !== "AUTHORISED" || b.IsReconciled === true || dateOf(b, "Date") < bankSince) continue;
    const ct = b.Contact;
    for (const k of [ct?.ContactID, ct?.Name]) if (k) pending.set(String(k), `${money(num(b.Total))} from ${ct?.Name ?? "this customer"} landed in the bank on ${dateOf(b, "Date")} and is not matched yet.`);
  }
  return pending;
}

export async function chasePlan(c: XeroClient, opts: ChaseOptions = {}, now = new Date()) {
  const today = isoDay(now);
  const [open, pending] = await Promise.all([openReceivables(c, today), pendingPaymentContacts(c, today, opts)]);
  const skipList = new Set((opts.skip ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));

  const rows = open
    .map((i) => {
      let outcome: Outcome;
      let reason: string;
      let skip_reason: SkipReason | null = null;
      const pend = pending.get(i.contact_id) ?? pending.get(i.contact);
      if (skipList.has(i.id.toLowerCase()) || skipList.has(i.number.toLowerCase())) {
        outcome = "Skip"; skip_reason = "on_skip_list";
        reason = "On the skip list, for example a disputed invoice. Left for the Owner.";
      } else if (i.days_overdue === 0) {
        outcome = "Skip"; skip_reason = "not_due";
        reason = `Not due yet. Due ${i.due}.`;
      } else if (pend) {
        outcome = "Skip"; skip_reason = "payment_pending";
        reason = `Payment pending. ${pend}`;
      } else {
        const stage = stageFor(i.days_overdue);
        if (!stage) {
          outcome = "Skip"; skip_reason = "too_early";
          reason = `Only ${i.days_overdue} days late. We wait until day 7.`;
        } else {
          outcome = stage;
          reason = stage === "Friendly reminder" ? `${i.days_overdue} days overdue. A friendly reminder.`
            : stage === "Firm reminder" ? `${i.days_overdue} days overdue. A firmer reminder.`
            : `${i.days_overdue} days overdue. Over 40 days, so the Owner phones. No email.`;
        }
      }
      return { id: i.id, number: i.number, contact: i.contact, amount: i.amount_due, due: i.due, days_overdue: i.days_overdue, outcome, skip_reason, reason };
    })
    .sort((a, b) => b.days_overdue - a.days_overdue);

  const n = (o: Outcome) => rows.filter((r) => r.outcome === o).length;
  const onHold = rows.filter((r) => r.skip_reason === "payment_pending").length;
  const chase = rows.length - n("Skip");
  return {
    to_chase: chase,
    skipped: n("Skip"),
    on_hold_payment_pending: onHold,
    headline: chase
      ? `${plural(chase, "invoice", "invoices")} to chase: ${plural(n("Friendly reminder"), "friendly reminder", "friendly reminders")}, ${plural(n("Firm reminder"), "firm reminder", "firm reminders")}, ${plural(n("Call the Owner"), "call for the Owner", "calls for the Owner")}. ${n("Skip")} skipped, ${onHold} of them because a payment is pending.`
      : `Nothing to chase. ${n("Skip")} skipped.`,
    rows,
  };
}

// ---------- Cash ----------

/** Money in and out over recent days, and what is owed. Xero's Accounting API gives movement, not bank balances, so we never claim one. */
export async function cashSummary(c: XeroClient, days = 30, now = new Date()) {
  const today = isoDay(now);
  const since = addDays(today, -days);
  const [open, payments, bank, bills] = await Promise.all([
    openReceivables(c, today),
    c.list("Payments", { where: `PaymentType=="ACCRECPAYMENT" AND Date>=${xeroDateTime(since)}` }),
    c.list("BankTransactions", { where: `Status=="AUTHORISED" AND Date>=${xeroDateTime(since)}` }),
    c.list("Invoices", { where: 'Type=="ACCPAY" AND Status=="AUTHORISED"', order: "DueDate" }),
  ]);
  const paid = payments.filter((p) => p.Status !== "DELETED" && p.PaymentType === "ACCRECPAYMENT" && dateOf(p, "Date") >= since);
  const tx = bank.filter((b) => b.Status === "AUTHORISED" && dateOf(b, "Date") >= since);
  const recv = tx.filter((b) => b.Type === "RECEIVE");
  const spend = tx.filter((b) => b.Type === "SPEND");
  const owedBills = bills.filter((b) => b.Type === "ACCPAY" && b.Status === "AUTHORISED" && num(b.AmountDue) > 0);
  const lateBills = owedBills.filter((b) => daysBetween(dateOf(b, "DueDate"), today) > 0);

  const owed = sumC(open, (i) => i.amount_due);
  const overdue = sumC(open.filter((i) => i.days_overdue > 0), (i) => i.amount_due);
  const fromInvoices = sumC(paid, (p) => num(p.Amount));
  const otherReceipts = sumC(recv, (b) => num(b.Total));
  const out = sumC(spend, (b) => num(b.Total));
  const billsOwed = sumC(owedBills, (b) => num(b.AmountDue));
  const note = "Money in and out only. Xero's Accounting API does not give bank balances, so this is movement, not a balance.";
  return {
    days,
    customers_owe: { total: owed, overdue, not_yet_due: dollars(cents(owed) - cents(overdue)) },
    money_in: { invoice_payments: fromInvoices, other_receipts: otherReceipts, total: dollars(cents(fromInvoices) + cents(otherReceipts)) },
    money_out: { bank_spend: out },
    net_movement: dollars(cents(fromInvoices) + cents(otherReceipts) - cents(out)),
    we_owe_suppliers: { total: billsOwed, overdue: sumC(lateBills, (b) => num(b.AmountDue)) },
    note,
    headline: `Customers owe ${money(owed)}, ${money(overdue)} of it overdue. Over ${days} days ${money(fromInvoices + otherReceipts)} came in and ${money(out)} went out. We owe suppliers ${money(billsOwed)}.`,
  };
}

// ---------- Contacts ----------

export async function findContacts(c: XeroClient, search: string) {
  const q = search.trim().toLowerCase();
  const rows = await c.list("Contacts", { searchTerm: search, order: "Name" });
  return rows
    .filter((r) => `${r.Name ?? ""} ${r.EmailAddress ?? ""}`.toLowerCase().includes(q))
    .slice(0, 20)
    .map((r) => ({
      id: String(r.ContactID),
      name: String(r.Name ?? ""),
      email: r.EmailAddress ? String(r.EmailAddress) : null,
      is_customer: r.IsCustomer === true,
      is_supplier: r.IsSupplier === true,
      status: String(r.ContactStatus ?? ""),
    }));
}

type Resolved = { ok: true; id: string; name: string } | { ok: false; status: string; candidates?: { id: string; name: string }[] };

async function resolveContact(c: XeroClient, who: { contact?: string; contact_id?: string }, kind: "customer" | "supplier"): Promise<Resolved> {
  if (who.contact_id) return { ok: true, id: who.contact_id, name: who.contact ?? "(contact chosen by ID)" };
  if (!who.contact?.trim()) return { ok: false, status: "Say which contact, by name or contact_id." };
  const found = (await findContacts(c, who.contact)).filter((x) => x.status !== "ARCHIVED" && (kind === "customer" ? x.is_customer || !x.is_supplier : x.is_supplier || !x.is_customer));
  const exact = found.filter((x) => x.name.toLowerCase() === who.contact!.trim().toLowerCase());
  const pick = exact.length === 1 ? exact : found;
  if (pick.length === 1) return { ok: true, id: pick[0].id, name: pick[0].name };
  if (pick.length === 0) return { ok: false, status: `No ${kind} contact matches "${who.contact}" in Xero. We never create contacts for you. Add it in Xero first, or pass contact_id.` };
  return { ok: false, status: `More than one ${kind} matches "${who.contact}". Pass contact_id to pick one.`, candidates: pick.map((x) => ({ id: x.id, name: x.name })) };
}

// ---------- Draft invoice from a job ----------

export interface JobLine {
  description: string;
  quantity?: number;
  unit_amount?: number;
}

const price = String.raw`\$?\s*([\d,]+(?:\.\d{1,2})?)`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const tidy = (s: string) => cap(s.replace(/\s+/g, " ").replace(/^[\s\-:,.]+|[\s\-:,.]+$/g, "").replace(/^(?:for|of|and|plus)\s+/i, ""));

/** Turns "3 hours labour at $120/hr, materials $450 for cabling" into line items. Deterministic: no price, no charge. */
export function parseJobDescription(text: string): { lines: JobLine[]; notes: string[] } {
  const segs = text.split(/[\n;]+|,(?!\d{3})|\bplus\b/i).map((s) => s.trim()).filter(Boolean);
  const lines: JobLine[] = [];
  const notes: string[] = [];
  for (const seg of segs) {
    let m = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b\s*(?:of\s+)?([A-Za-z][A-Za-z \-]*?)?\s*(?:at|@)\s*${price}\s*(?:\/\s*(?:hr|hour|h)|per\s+(?:hr|hour))?`, "i").exec(seg);
    if (m) { lines.push({ description: tidy(m[2] || "Labour"), quantity: Number(m[1]), unit_amount: Number(m[3].replace(/,/g, "")) }); continue; }
    m = new RegExp(String.raw`^(\d+(?:\.\d+)?)\s*(?:x|×)?\s+(.+?)\s+(?:at|@)\s*${price}(?:\s*(?:each|ea))?\s*$`, "i").exec(seg);
    if (m) { lines.push({ description: tidy(m[2]), quantity: Number(m[1]), unit_amount: Number(m[3].replace(/,/g, "")) }); continue; }
    m = new RegExp(String.raw`\$\s*([\d,]+(?:\.\d{1,2})?)`).exec(seg);
    if (m) {
      const rest = tidy(seg.replace(m[0], " ").replace(/\s{2,}/g, " "));
      lines.push({ description: rest || "Item", quantity: 1, unit_amount: Number(m[1].replace(/,/g, "")) });
      continue;
    }
    notes.push(tidy(seg));
  }
  return { lines, notes };
}

interface Money3 { subtotal: number; gst: number; total: number }

function totalsFor(lines: { quantity: number; unit_amount: number }[], inclusive: boolean): Money3 {
  let sub = 0, gst = 0;
  for (const l of lines) {
    const amt = cents(l.quantity * l.unit_amount);
    if (inclusive) { const t = Math.round(amt / 11); gst += t; sub += amt - t; }
    else { gst += Math.round(amt * 0.1); sub += amt; }
  }
  return { subtotal: dollars(sub), gst: dollars(gst), total: dollars(sub + gst) };
}

const idempotencyKey = (body: unknown) => `xms-${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 40)}`;

export interface WriteOptions {
  /** Optional AccountCode for sales lines. We leave it off unless you set XERO_SALES_ACCOUNT_CODE. */
  salesAccountCode?: string;
  /** Optional AccountCode for bill lines (XERO_BILL_ACCOUNT_CODE). */
  billAccountCode?: string;
}

async function post(c: XeroClient, body: Row, kind: string) {
  const row = await c.create("Invoices", body, { idempotencyKey: idempotencyKey(body) });
  const xeroStatus = String(row.Status ?? "");
  return {
    created: true as const,
    invoice_id: String(row.InvoiceID ?? ""),
    invoice_number: String(row.InvoiceNumber ?? ""),
    xero_status: xeroStatus,
    ...(xeroStatus !== "DRAFT" ? { warning: `Xero reports status ${xeroStatus}, not DRAFT. Check ${kind} in Xero straight away.` } : {}),
    link: row.InvoiceID ? `https://go.xero.com/${row.Type === "ACCPAY" ? "AccountsPayable" : "AccountsReceivable"}/Edit.aspx?InvoiceID=${row.InvoiceID}` : undefined,
  };
}

export interface InvoiceFromJobInput {
  contact?: string;
  contact_id?: string;
  job_description: string;
  items?: { description: string; quantity: number; unit_amount: number }[];
  amounts_include_gst?: boolean;
  due_days?: number;
  reference?: string;
}

/** A write. Dry run until confirm=true, and it is only ever created as DRAFT: the Status in the request is a literal, never an input. */
export async function invoiceFromJob(c: XeroClient, input: InvoiceFromJobInput, confirm = false, opts: WriteOptions = {}, now = new Date()) {
  const who = await resolveContact(c, input, "customer");
  if (!who.ok) return { created: false as const, status: who.status, candidates: who.candidates };

  const parsed = input.items?.length ? { lines: input.items as JobLine[], notes: [] as string[] } : parseJobDescription(input.job_description);
  const priced = parsed.lines.filter((l) => l.quantity !== undefined && l.unit_amount !== undefined) as { description: string; quantity: number; unit_amount: number }[];
  if (!priced.length) {
    return { created: false as const, status: "No priced lines found. Give amounts like '3 hours labour at $120/hr, materials $450', or pass items. We never invent prices.", notes: parsed.notes };
  }
  const inclusive = input.amounts_include_gst === true;
  const today = isoDay(now);
  const body: Row = {
    Type: "ACCREC",
    Status: "DRAFT",
    Contact: { ContactID: who.id },
    Date: today,
    DueDate: addDays(today, input.due_days ?? 14),
    LineAmountTypes: inclusive ? "Inclusive" : "Exclusive",
    ...(input.reference ? { Reference: input.reference.slice(0, 255) } : {}),
    LineItems: [
      ...priced.map((l) => ({
        Description: l.description, Quantity: l.quantity, UnitAmount: l.unit_amount, TaxType: "OUTPUT",
        ...(opts.salesAccountCode ? { AccountCode: opts.salesAccountCode } : {}),
      })),
      ...parsed.notes.map((n) => ({ Description: n })),
    ],
  };
  const totals = totalsFor(priced, inclusive);
  const view = { contact: who.name, lines: priced, note_lines: parsed.notes, totals, gst_basis: inclusive ? "Amounts include GST" : "Amounts are before GST, 10% GST added" };
  if (!confirm) {
    return { created: false as const, status: "Dry run. Nothing created in Xero. Call again with confirm=true to create a DRAFT invoice.", ...view, request_preview: body };
  }
  return { status: "Draft invoice created in Xero. It is DRAFT: not approved and not sent.", ...view, ...(await post(c, body, "the invoice")) };
}

// ---------- Draft bill from a supplier document ----------

export interface BillFromDocumentInput {
  text: string;
  mode?: "deterministic" | "claude";
  contact_id?: string;
}

export interface ExtractContext extends ClaudeConfig {}

export async function billFromDocument(
  c: XeroClient,
  input: BillFromDocumentInput,
  confirm = false,
  ctx: ExtractContext = {},
  opts: WriteOptions = {},
  now = new Date(),
) {
  const mode = input.mode ?? "deterministic";
  let ex: Extracted;
  try {
    ex = mode === "claude" ? await extractWithClaude(input.text, ctx) : parseSupplierInvoice(input.text);
  } catch (e) {
    return { created: false as const, status: e instanceof Error ? e.message : String(e), mode };
  }
  const check = validateGst(ex);
  const blockers = [...check.issues];
  if (!ex.supplier) blockers.push("No supplier name found.");

  const who = ex.supplier || input.contact_id ? await resolveContact(c, { contact: ex.supplier, contact_id: input.contact_id }, "supplier") : null;
  if (who && !who.ok) blockers.push(who.status);

  let duplicate = false;
  if (who?.ok && ex.invoice_number) {
    const bills = await c.list("Invoices", { where: `Type=="ACCPAY" AND InvoiceNumber=="${ex.invoice_number.replace(/"/g, "")}"` });
    duplicate = bills.some((b) => b.Type === "ACCPAY" && b.Status !== "VOIDED" && b.Status !== "DELETED" && String(b.InvoiceNumber) === ex.invoice_number && (!who.id || b.Contact?.ContactID === who.id));
    if (duplicate) blockers.push(`A bill numbered ${ex.invoice_number} already exists for this supplier.`);
  }

  const today = isoDay(now);
  const lines = ex.lines.length
    ? ex.lines
    : [{ description: `Supplier invoice ${ex.invoice_number ?? ""}`.trim(), quantity: 1, unit_amount: ex.amounts_include_gst ? check.computed.total : check.computed.subtotal }];
  const gstFree = check.ok && check.computed.gst === 0;
  const body: Row = {
    Type: "ACCPAY",
    Status: "DRAFT",
    Contact: { ContactID: who?.ok ? who.id : "" },
    ...(ex.invoice_number ? { InvoiceNumber: ex.invoice_number } : {}),
    Date: ex.date ?? today,
    ...(ex.due_date ? { DueDate: ex.due_date } : {}),
    LineAmountTypes: ex.amounts_include_gst ? "Inclusive" : "Exclusive",
    LineItems: lines.map((l) => ({
      Description: l.description, Quantity: l.quantity, UnitAmount: l.unit_amount, TaxType: gstFree ? "EXEMPTEXPENSES" : "INPUT",
      ...(opts.billAccountCode ? { AccountCode: opts.billAccountCode } : {}),
    })),
  };
  const view = {
    mode,
    extracted: { supplier: ex.supplier, abn: ex.abn ?? null, invoice_number: ex.invoice_number ?? null, date: ex.date ?? null, due_date: ex.due_date ?? null, lines: ex.lines, printed: { subtotal: ex.subtotal ?? null, gst: ex.gst ?? null, total: ex.total ?? null }, amounts_include_gst: ex.amounts_include_gst },
    gst_check: { ok: check.ok, issues: check.issues, notes: check.notes, recomputed: check.computed },
    ...(ex.date ? {} : { notes: ["No invoice date found, so the draft is dated today."] }),
  };
  if (blockers.length) {
    return { created: false as const, status: `Blocked: ${blockers.join(" ")} Nothing was sent to Xero.`, blockers, ...view };
  }
  if (!confirm) {
    return { created: false as const, status: "Dry run. Nothing created in Xero. Call again with confirm=true to create a DRAFT bill.", ...view, request_preview: body };
  }
  return { status: "Draft bill created in Xero. It is DRAFT: not approved and not paid.", ...view, ...(await post(c, body, "the bill")) };
}
