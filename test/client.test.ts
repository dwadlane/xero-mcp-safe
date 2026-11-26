import { describe, expect, it, vi } from "vitest";
import { HttpClient, TOKEN_URL, XeroError } from "../src/client.js";

const cfg = { tenantId: "tenant-123", accessToken: "tok" };
const f = (...rs: Response[]) => {
  const m = vi.fn();
  for (const r of rs) m.mockResolvedValueOnce(r);
  return m;
};
const json = (o: unknown, init?: ResponseInit) => new Response(JSON.stringify(o), init);
const as = (m: ReturnType<typeof vi.fn>) => m as unknown as typeof fetch;
const noSleep = () => vi.fn(async (_ms: number) => {});

describe("HttpClient", () => {
  it("sends the bearer token, tenant header, where filter and paging", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ InvoiceID: `a${i}` }));
    const m = f(json({ Invoices: page1 }), json({ Invoices: [{ InvoiceID: "last" }] }));
    const rows = await new HttpClient(cfg, as(m), noSleep()).list("Invoices", { where: 'Type=="ACCREC" AND Status=="AUTHORISED"', order: "DueDate" });
    expect(rows).toHaveLength(101);
    const [url, init] = m.mock.calls[0];
    expect(url).toContain("https://api.xero.com/api.xro/2.0/Invoices?");
    expect(url).toContain("where=Type%3D%3D%22ACCREC%22%20AND%20Status%3D%3D%22AUTHORISED%22");
    expect(url).toContain("page=1");
    expect(m.mock.calls[1][0]).toContain("page=2");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.headers["xero-tenant-id"]).toBe("tenant-123");
  });

  it("waits for Retry-After on a 429 and then succeeds", async () => {
    const sleep = noSleep();
    const m = f(new Response("", { status: 429, headers: { "Retry-After": "7" } }), json({ Contacts: [{ ContactID: "1" }] }));
    const rows = await new HttpClient(cfg, as(m), sleep).list("Contacts");
    expect(rows).toHaveLength(1);
    expect(sleep).toHaveBeenCalledWith(7000);
    expect(m).toHaveBeenCalledTimes(2);
  });

  it("caps the wait, gives up after the retries and says so plainly", async () => {
    const sleep = noSleep();
    const m = vi.fn().mockImplementation(async () => new Response("", { status: 429, headers: { "Retry-After": "600" } }));
    await expect(new HttpClient({ ...cfg, maxRetries: 2 }, as(m), sleep).list("Invoices")).rejects.toThrow(/rate limit/);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(60_000);
    expect(m).toHaveBeenCalledTimes(3);
  });

  it("refreshes an expired token once through identity.xero.com and retries", async () => {
    const onTokens = vi.fn();
    const m = f(new Response("", { status: 401 }), json({ access_token: "new", refresh_token: "r2" }), json({ Invoices: [] }));
    await new HttpClient({ ...cfg, refreshToken: "r1", clientId: "cid", clientSecret: "secret", onTokens }, as(m), noSleep()).list("Invoices");
    const [url, init] = m.mock.calls[1];
    expect(url).toBe(TOKEN_URL);
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from("cid:secret").toString("base64")}`);
    expect(String(init.body)).toContain("grant_type=refresh_token");
    expect(m.mock.calls[2][1].headers.Authorization).toBe("Bearer new");
    expect(onTokens).toHaveBeenCalledWith({ accessToken: "new", refreshToken: "r2" });
  });

  it("explains a 401 it cannot refresh and a 403", async () => {
    await expect(new HttpClient(cfg, as(f(new Response("", { status: 401 }))), noSleep()).list("Invoices")).rejects.toThrow(/credentials/);
    await expect(new HttpClient(cfg, as(f(new Response("", { status: 403 }))), noSleep()).list("Invoices")).rejects.toThrow(/scopes/);
  });

  it("retries a GET on a 5xx but never a POST", async () => {
    const get = f(new Response("", { status: 503 }), json({ Invoices: [] }));
    await new HttpClient(cfg, as(get), noSleep()).list("Invoices");
    expect(get).toHaveBeenCalledTimes(2);

    const post = vi.fn().mockResolvedValue(new Response("boom", { status: 500 }));
    await expect(new HttpClient(cfg, as(post), noSleep()).create("Invoices", { Type: "ACCREC", Status: "DRAFT" })).rejects.toThrow(/500/);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("POSTs the draft body with an Idempotency-Key and returns the created row", async () => {
    const m = f(json({ Invoices: [{ InvoiceID: "new-1", Status: "DRAFT" }] }));
    const row = await new HttpClient(cfg, as(m), noSleep()).create("Invoices", { Type: "ACCREC", Status: "DRAFT" }, { idempotencyKey: "xms-abc" });
    expect(row.InvoiceID).toBe("new-1");
    const [url, init] = m.mock.calls[0];
    expect(init.method).toBe("POST");
    expect(url).toContain("/Invoices?summarizeErrors=false");
    expect(init.headers["Idempotency-Key"]).toBe("xms-abc");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ Type: "ACCREC", Status: "DRAFT" });
  });

  it("surfaces Xero validation messages", async () => {
    const m = f(json({ Elements: [{ ValidationErrors: [{ Message: "Account code '999' is not a valid code" }] }] }, { status: 400 }));
    await expect(new HttpClient(cfg, as(m), noSleep()).create("Invoices", { Status: "DRAFT" })).rejects.toThrow(/Account code '999'/);
  });

  it("calls the aged receivables report with the contactID", async () => {
    const m = f(json({ Reports: [] }));
    await new HttpClient(cfg, as(m), noSleep()).report("AgedReceivablesByContact", { contactID: "abc", date: "2026-11-27" });
    expect(m.mock.calls[0][0]).toBe("https://api.xero.com/api.xro/2.0/Reports/AgedReceivablesByContact?contactID=abc&date=2026-11-27");
  });

  it("refuses to start without a tenant ID or any way to get a token", () => {
    expect(() => new HttpClient({ tenantId: "", accessToken: "t" })).toThrow(XeroError);
    expect(() => new HttpClient({ tenantId: "x" })).toThrow(/XERO_ACCESS_TOKEN/);
  });
});
