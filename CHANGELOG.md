# Changelog

All notable changes to Xero MCP Safe are listed here.

## 0.1.0 (2026-11-27)

First release. Untested against a live Xero organisation.

- Read tools: `overdue_invoices`, `chase_plan` (friendly reminder, firm reminder, call the Owner, skip because a payment is pending), `cash_summary`, `aged_receivables`, `find_contacts`.
- Gated write tools, dry run until `confirm=true`, DRAFT only: `invoice_from_job` (ACCREC with GST) and `bill_from_document` (ACCPAY, GST maths checked in whole cents).
- Deterministic supplier invoice parser, plus an optional Claude mode with `XERO_EXTRACT_MODEL` falling back to `claude-haiku-5-5`.
- 429 handling with Retry-After, token refresh, idempotency keys on writes, no retry of writes on server errors.
- Demo books for Bright Spark Electrical, a stdio smoke test and CI on Node 22.
