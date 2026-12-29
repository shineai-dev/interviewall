# Security Policy

## Reporting a Vulnerability

Use GitHub's **Security → Report a vulnerability** when available, or contact a maintainer privately. Do not publish exploit details, credentials, recordings, or personal workspace data in a public issue.

Include the affected version or commit, impact, reproduction steps, and any sanitized evidence. If no private channel is available, open only a minimal issue asking for a private reporting route.

## Supported Scope

This repository contains version `0.1.0` in active local development. Security fixes target the current development tree. No released installer or long-term support release is advertised.

## Security Model

InterviewAll is designed as a single-user, local-workspace application.

- The Node service listens on `127.0.0.1` and validates loopback Host and browser Origin headers.
- A workspace identifier is checked in requests and responses so clients can detect a service belonging to another workspace.
- The Electron shell restricts navigation, redirects, network requests, new windows, and webviews to the verified local origin. It enables context isolation, sandboxing, and web security, and disables Node integration.
- Microphone permission is limited to pure audio requests from the trusted main window and exact verified origin.
- Model and speech credentials are stored by the local service. Windows uses the current user's DPAPI. The optional non-Windows speech vault uses `INTERVIEWALL_SPEECH_VAULT_KEY`, a base64-encoded 32-byte key that must be retained across restarts. This setting does not replace DPAPI for model credentials.
- Call diagnostics store metadata about model and speech requests. They omit prompts, response bodies, recordings, keys, and raw exceptions.
- Resumes, answers, reports, settings, speech drafts, and diagnostic metadata remain in the chosen workspace directory. Protect that directory with appropriate operating-system account and disk controls.

## Optional LAN bridge

`npm run lan` exposes the full workspace on one private IPv4 address, port 4186. It requires HTTPS with a temporary self-signed certificate and a per-launch Basic authentication password. Verify the fingerprint on the host before signing in. Protect the plaintext credentials file in `%LOCALAPPDATA%`, never share it, and stop the bridge when finished. Use only trusted devices on a trusted subnet. The bridge does not create separate user accounts. See [LAN setup](docs/guide.md#lan).

## Operational Guidance

- Do not expose the loopback service through a router, reverse proxy, tunnel, or shared network interface unless the bridge deliberately provides authentication and transport security.
- Workspace separation is a consistency boundary for local clients. It does not provide multi-user authorization.
- Treat configured agent commands and remote model or speech endpoints as trusted integrations. Review what data you send to third-party services before enabling them.
- Stop InterviewAll before copying a workspace. Restore it at the same physical path because workspace identity is path-bound.
- Remove a workspace only after confirming that you no longer need its resumes, reports, drafts, diagnostics, or saved credentials.

## Dependency review

Run `npm audit --omit=dev` and `npm audit` before publishing. InterviewAll uses `agent-passage@0.5.1`, which replaces the previous HTML conversion dependency chain with `parse5-sax-parser`. The lockfile no longer includes `html-to-text`, `htmlparser2` or `domutils`. Review new advisories against the current lockfile and retest model adapters after dependency changes.

## Out of Scope

Reports about the security of third-party model, agent, or speech providers should go to those providers. Attacks that require a compromised Windows account, administrator access, or a modified build are outside the local trust model.
