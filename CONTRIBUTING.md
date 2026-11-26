# Contributing

Thanks for helping make Xero MCP Safe better. Small, focused changes are easiest to review.

1. Open an issue first for anything bigger than a small fix, so we can agree on the approach.
2. Fork the repo and make your change.
3. Run `npm install && npm test`. It builds first and all tests must pass.
4. Open a pull request that says what changed and why.

Any change that writes to Xero must stay gated behind `XERO_ALLOW_WRITES=1`, default to a dry run, and create DRAFT documents only.

By contributing you agree your work is shared under the MIT license.
