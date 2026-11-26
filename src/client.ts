export type Row = Record<string, any>;

export type Resource = "Invoices" | "Contacts" | "Payments" | "BankTransactions";

export interface ListOpts {
  /** Xero `where` filter, for example: Type=="ACCREC" AND Status=="AUTHORISED" */
  where?: string;
  order?: string;
  searchTerm?: string;
}

/** Every tool talks to Xero through this, so the demo books and the live API run the same code. */
export interface XeroClient {
  list(resource: Resource, opts?: ListOpts): Promise<Row[]>;
  report(name: "AgedReceivablesByContact", params: Record<string, string>): Promise<Row>;
  create(resource: "Invoices", body: Row, opts?: { idempotencyKey?: string }): Promise<Row>;
}

export class XeroError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export interface XeroTokens {
  accessToken?: string;
  refreshToken?: string;
}

export interface XeroConfig extends XeroTokens {
  tenantId: string;
  clientId?: string;
  clientSecret?: string;
  /** Called when a refresh hands back new tokens. Xero refresh tokens are single use, so persist them. */
  onTokens?: (t: Required<XeroTokens>) => void;
  /** Retries after a 429. Default 3. */
  maxRetries?: number;
  /** The longest we will wait on one Retry-After. Default 60 seconds. */
  maxWaitMs?: number;
}

export const API_BASE = "https://api.xero.com/api.xro/2.0";
export const TOKEN_URL = "https://identity.xero.com/connect/token";
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export class HttpClient implements XeroClient {
  private token?: string;
  private refreshToken?: string;

  constructor(
    private readonly cfg: XeroConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    if (!cfg.tenantId) throw new XeroError("XERO_TENANT_ID is not set.");
    if (!cfg.accessToken && !(cfg.refreshToken && cfg.clientId && cfg.clientSecret)) {
      throw new XeroError("Set XERO_ACCESS_TOKEN, or XERO_REFRESH_TOKEN with XERO_CLIENT_ID and XERO_CLIENT_SECRET.");
    }
    this.token = cfg.accessToken;
    this.refreshToken = cfg.refreshToken;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "xero-tenant-id": this.cfg.tenantId, Accept: "application/json" };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  /** Swap the refresh token for a new access token at identity.xero.com. */
  async refresh(): Promise<boolean> {
    const { clientId, clientSecret } = this.cfg;
    if (!this.refreshToken || !clientId || !clientSecret) return false;
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: this.refreshToken }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { access_token?: string; refresh_token?: string };
    if (!data.access_token) return false;
    this.token = data.access_token;
    if (data.refresh_token) this.refreshToken = data.refresh_token;
    this.cfg.onTokens?.({ accessToken: this.token, refreshToken: this.refreshToken ?? "" });
    return true;
  }

  private async describe(res: Response): Promise<string> {
    const raw = (await res.text()).slice(0, 2000);
    try {
      const j = JSON.parse(raw);
      const msgs: string[] = [];
      for (const el of j.Elements ?? []) for (const v of el.ValidationErrors ?? []) msgs.push(v.Message);
      return msgs.length ? msgs.join("; ") : String(j.Message ?? j.Detail ?? raw).slice(0, 300);
    } catch {
      return raw.slice(0, 300);
    }
  }

  /**
   * One request with the Xero rules built in:
   * 401 refreshes the token once, 429 waits for Retry-After and tries again (Xero allows 60 calls a minute),
   * and a 5xx is retried for GET only, so a write is never sent twice by accident.
   */
  private async send(method: "GET" | "POST", url: string, body?: unknown, extra: Record<string, string> = {}): Promise<Row> {
    const maxRetries = this.cfg.maxRetries ?? 3;
    const maxWait = this.cfg.maxWaitMs ?? 60_000;
    let refreshed = false;
    let attempt = 0;
    for (;;) {
      const res = await this.fetchImpl(url, {
        method,
        headers: { ...this.headers(), ...extra, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 401 && !refreshed && (await this.refresh())) {
        refreshed = true;
        continue;
      }
      if (res.status === 401) throw new XeroError("Xero rejected the credentials (401). Check the access token, or refresh it.", 401);
      if (res.status === 403) throw new XeroError("Xero says this connection can't do that (403). Check the app's scopes and the organisation.", 403);
      if (res.status === 429) {
        if (attempt >= maxRetries) throw new XeroError("Xero rate limit hit (60 calls a minute) and retries ran out. Try again in a minute.", 429);
        const secs = Number(res.headers.get("Retry-After"));
        await this.sleep(Math.min(Number.isFinite(secs) && secs > 0 ? secs * 1000 : 5000, maxWait));
        attempt++;
        continue;
      }
      if (res.status >= 500 && method === "GET" && attempt < maxRetries) {
        await this.sleep(Math.min(500 * 2 ** attempt, maxWait));
        attempt++;
        continue;
      }
      if (!res.ok) throw new XeroError(`Xero returned ${res.status}: ${await this.describe(res)}`, res.status);
      return (await res.json()) as Row;
    }
  }

  async list(resource: Resource, opts: ListOpts = {}): Promise<Row[]> {
    const out: Row[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams();
      if (opts.where) q.set("where", opts.where);
      if (opts.order) q.set("order", opts.order);
      if (opts.searchTerm) q.set("searchTerm", opts.searchTerm);
      q.set("page", String(page));
      q.set("pageSize", String(PAGE_SIZE));
      const data = await this.send("GET", `${API_BASE}/${resource}?${q.toString().replace(/\+/g, "%20")}`);
      const rows = (data[resource] as Row[]) ?? [];
      out.push(...rows);
      if (rows.length < PAGE_SIZE) break;
    }
    return out;
  }

  async report(name: "AgedReceivablesByContact", params: Record<string, string>): Promise<Row> {
    const q = new URLSearchParams(params);
    return this.send("GET", `${API_BASE}/Reports/${name}?${q.toString()}`);
  }

  async create(resource: "Invoices", body: Row, opts: { idempotencyKey?: string } = {}): Promise<Row> {
    const extra: Record<string, string> = opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {};
    const data = await this.send("POST", `${API_BASE}/${resource}?summarizeErrors=false`, body, extra);
    const row = (data[resource] as Row[] | undefined)?.[0];
    if (!row) throw new XeroError("Xero accepted the request but returned no invoice.");
    return row;
  }
}
