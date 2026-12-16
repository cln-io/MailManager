# Security policy

## Reporting a vulnerability

Please do **not** open a public issue, discussion or pull request for a security problem.

Report it privately through GitHub's private vulnerability reporting: on this repository, open the **Security**
tab and choose **Report a vulnerability**. Include what you found, how to reproduce it, the version (`GET /healthz`
shows `version` and `git_sha`) and the configuration switches involved (never real credentials, keys or mail).

You will get an answer in the advisory thread. Once a fix is available, the advisory is published with credit to
the reporter unless you ask otherwise.

## Supported versions

MailManager is pre-1.0: only the latest commit on `main` (and the image built from it) receives fixes.

## Scope notes

- The safety defaults (read-only, writes / rules / MCP / webhooks / PGP / UI off) are part of the security design:
  a way around a switch or a role check is a vulnerability.
- Known limitations that are documented as such (docs/KNOWN-GAPS.md, for example the webhook host allow list
  matching names rather than resolved addresses) are not new findings, but better mitigations are welcome.
