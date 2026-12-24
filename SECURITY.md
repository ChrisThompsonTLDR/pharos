# Security policy

Report a security problem privately through GitHub: open the [Security tab](https://github.com/christhompsontldr/pharos/security) of the repository and choose **Report a vulnerability**. Only the maintainers see the report. Do not open a public issue or pull request for it.

Say which version you run (`GET /health` reports it), how to reproduce the problem and what an attacker gains. Leave out real connection strings, passwords and workflow data.

Fixes go into the newest release; older versions get no separate fix. [docs/security-review.md](docs/security-review.md) holds the threat model, what counts as a finding, and the findings of the review before the first release.
