# Security Policy

## Supported version

Only the version deployed for the RUET CSE Fest 2K27 Byte City
preliminary (Mission 01, Night Watch) is supported. There are no
released versions and no production users.

All customers, accounts, events and texts handled by this service are
synthetic. Byte City Bank is fictional. No real customer data and no
real payment system is involved.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: open the repository's
**Security** tab and use **Report a vulnerability** (private
vulnerability reporting), or contact the repository owner directly.

Please include:

- what the issue is and where it is (endpoint, file, or rule handling);
- steps to reproduce it, with a minimal example event if relevant;
- what you expected to happen and what happened instead.

We will acknowledge the report, investigate, and fix confirmed issues
in the supported version. Please give us a reasonable chance to fix
the issue before disclosing it publicly.

## Scope

In scope: the `/health` and `/decide` endpoints, request validation,
session isolation, ordering and duplicate handling, balance and hold
accounting, and the English rule compiler.

Out of scope: the hosting platform itself, GitHub, and any service
this repository does not operate. Please report platform issues to
the platform provider.

## Security notes for this service

- No secrets are stored in this repository. Configuration comes from
  the hosting environment.
- The service has no runtime dependencies.
- Memo and other free-text fields are treated as data only, never as
  instructions.
- Invalid events change no state and do not take their sequence turn.
- Sessions are isolated: state never carries over between nights.

## Code scanning triage

GitHub AI code scanning alerts for this repository are triaged in
[docs/security-scan-triage.md](docs/security-scan-triage.md): each alert
with a verdict (fixed, or false positive by design) and the reasoning.
