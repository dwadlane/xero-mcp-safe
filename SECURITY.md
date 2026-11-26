# Security Policy

## Reporting a Problem

If you find a security issue, please email dwad@gaps2gains.com with the details and steps to reproduce. Please don't post it in a public issue first. We reply within a few business days and will credit you if you want.

## How Xero MCP Safe Handles Your Data

- **Read-only by default.** The write tools are not registered unless `XERO_ALLOW_WRITES=1`.
- **Drafts only.** Writes create DRAFT invoices and bills. The status is fixed in code, never an input, so nothing is approved, sent or paid.
- **Dry run first.** Writes do nothing until `confirm=true`.
- **Your keys stay on your machine.** Tokens are read from environment variables and sent only to Xero. We never log them. If you set `XERO_TOKEN_FILE`, refreshed tokens are written there with mode 600.
- **Claude mode is opt-in.** `bill_from_document` sends document text to the Anthropic API only when you pass `mode=claude` and set `ANTHROPIC_API_KEY`. The default parser makes no network calls.
- Demo mode makes no network calls at all.

## Supported Versions

The latest release gets fixes.
