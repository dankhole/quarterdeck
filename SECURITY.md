# Security Policy

## Reporting a vulnerability

Please do not report security issues through public GitHub issues, discussions, or pull requests.

Instead, use GitHub's [private vulnerability reporting](https://github.com/dankhole/quarterdeck/security/advisories/new) to open a private advisory. This routes the report directly to the maintainers and keeps details off the public tracker until a fix is ready.

When reporting, please include:

- A description of the issue and its impact.
- Steps to reproduce, or a minimal proof of concept.
- The Quarterdeck version (`quarterdeck --version`) and your OS / Node version.
- Any suggested mitigation, if you have one.

You should expect an initial response within a few business days. Coordinated disclosure timing will be agreed on a case-by-case basis.

## Supported versions

Quarterdeck is pre-1.0 and under active development. Only the latest published release receives security fixes; older versions are not patched. For source builds, use the latest maintained repository revision. See the [installation and update guide](README.md#updates-and-removal).

## Scope

In scope:

- The `quarterdeck` CLI and runtime server.
- The bundled React renderer and authenticated local runtime transport.
- The opt-in [mobile companion](docs/mobile-companion.md): pairing, revocation, network admission, project-scoped data and task commands. Remote compromise can affect local code-running agents. The operator controls private network admission through an HTTPS reverse proxy and its access policy. Quarterdeck's pairing is separate from that network boundary. Never expose the companion publicly or publish the desktop runtime.
- The macOS and Windows desktop shells and their runtime/host integration boundaries.
- Build, packaging, and release tooling in this repository.

Out of scope:

- Vulnerabilities in third-party agent CLIs (`claude`, `codex`, or `pi`). Report those to the respective upstream projects.
- Issues that require already having local code execution on the machine running Quarterdeck, since the runtime is intended to be run locally by the user who owns the repository.
