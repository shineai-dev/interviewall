# Source publication checklist

Use this list before making a fork, mirror or first public repository visible.

- [ ] Confirm the owners' license choice, copyright notices and redistribution rights for source, audio fixtures and documentation. Review dependencies separately. The npm package is private to prevent accidental registry publication.
- [ ] Review the exact refs to publish. Check author and committer email addresses, old paths, removed archives, branches, tags, attachments and large objects. A deletion in the latest tree leaves earlier versions in Git. Use an approved clean source export if historical material cannot be shared.
- [ ] From a clean checkout, run the checks below. Resolve private credentials by rotation before any publication. The narrow exception in `.gitleaks.toml` matches only the [public Edge voice client value](https://github.com/rany2/edge-tts/blob/master/src/edge_tts/constants.py) in the speech adapter. Review any change to this exception.
- [ ] Review the [security policy](../SECURITY.md), outstanding dependency advisories and provider terms. Verify the documented Windows launch commands, fixture licensing and microphone permission behavior.
- [ ] Inspect screenshots and sample data. Publish only the reviewed PNGs. Keep traces, workspaces, credentials, personal recordings and test logs private.
- [ ] Enable private vulnerability reporting, secret scanning and push protection where available. Require the Windows validation and secret scan jobs on the default branch after their first successful runs.

```powershell
gitleaks git --log-opts=--all --redact=100 --max-archive-depth=3 .
gitleaks dir --redact=100 --max-archive-depth=3 .
node .github/check-docs.mjs
npm ci
npm audit --omit=dev
npm run typecheck
npm test -- --maxWorkers=2
npm run build
npx playwright test --workers=1
```

Keep an independent record of the reviewed commit and test results. Review the actual publication bundle again if it differs from that commit.
