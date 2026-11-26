#!/usr/bin/env node
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HttpClient } from "./client.js";
import { DemoClient } from "./demo.js";
import { buildServer } from "./server.js";

const e = process.env;
const tokenFile = e.XERO_TOKEN_FILE;
let saved: { accessToken?: string; refreshToken?: string } = {};
if (tokenFile && existsSync(tokenFile)) {
  try { saved = JSON.parse(readFileSync(tokenFile, "utf8")); } catch { /* ignore a bad file and use the env */ }
}

const hasLive = Boolean(e.XERO_TENANT_ID && (e.XERO_ACCESS_TOKEN || saved.accessToken || e.XERO_REFRESH_TOKEN || saved.refreshToken));
const hasCreds = Boolean(e.XERO_ACCESS_TOKEN || saved.accessToken || e.XERO_REFRESH_TOKEN || saved.refreshToken);
if (e.XERO_DEMO !== "1" && hasCreds && !e.XERO_TENANT_ID) {
  console.error("xero-mcp-safe: found Xero credentials but XERO_TENANT_ID is not set. Set it, or set XERO_DEMO=1.");
  process.exit(1);
}
const demo = e.XERO_DEMO === "1" || !hasLive;
const client = demo
  ? new DemoClient()
  : new HttpClient({
      tenantId: e.XERO_TENANT_ID!,
      accessToken: saved.accessToken ?? e.XERO_ACCESS_TOKEN,
      refreshToken: saved.refreshToken ?? e.XERO_REFRESH_TOKEN,
      clientId: e.XERO_CLIENT_ID,
      clientSecret: e.XERO_CLIENT_SECRET,
      // Xero refresh tokens are single use. If you set XERO_TOKEN_FILE we keep the newest pair there (mode 600).
      onTokens: tokenFile ? (t) => { writeFileSync(tokenFile, JSON.stringify(t), { mode: 0o600 }); chmodSync(tokenFile, 0o600); } : undefined,
    });

if (demo) console.error("xero-mcp-safe: no Xero credentials, running on demo books (Bright Spark Electrical). Nothing leaves this machine.");
const allowWrites = demo || e.XERO_ALLOW_WRITES === "1";
const skip = (e.XERO_SKIP_INVOICES ?? "").split(",").map((x) => x.trim()).filter(Boolean);

await buildServer(client, {
  allowWrites,
  skip,
  extract: { apiKey: e.ANTHROPIC_API_KEY, model: e.XERO_EXTRACT_MODEL || undefined },
  write: { salesAccountCode: e.XERO_SALES_ACCOUNT_CODE || undefined, billAccountCode: e.XERO_BILL_ACCOUNT_CODE || undefined },
}).connect(new StdioServerTransport());
