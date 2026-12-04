# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub security advisories:
[report a vulnerability](https://github.com/HossamSanad/genai-gateway/security/advisories/new)
on `HossamSanad/genai-gateway`. Do not open a public issue for a security problem.

Include what you found, how to reproduce it (configuration, request, expected and actual
behaviour), and the commit you tested. The fix is coordinated on the advisory, and the advisory
is published once the fix is on the default branch.

## Scope

The gateway service in `packages/gateway`. The threat model, the protections in place and the
known limitations are documented in [`docs/security.md`](docs/security.md); behaviour listed
there as a known limitation is not a vulnerability by itself, but ways to exploit it beyond what
is described are welcome reports.

## Supported versions

Only the latest commit on the default branch is supported; there are no maintained release
branches.
