# GitHub MCP PR forms versus tool approval

Research date: 2026-11-27. Scope: first-party GitHub MCP source/docs at **v2.3.0**, plus clearly labelled community reports. Read-only research; no mutation probes, credentials, configuration changes, browser clicks, commits or pushes.

## Conclusion

**There is a supported server-side opt-out of repeated GitHub PR/issue edit forms:** `mcp_apps_disable_form_deferral`. It is explicitly documented in the v2.3.0 Server Configuration Guide. This is not a trick to simulate Submit, not a fabricated confirmation, and not the same setting as Codex tool approval. Configure it only after the user authorizes the desired delegation scope; retain ordinary host permissions, OAuth requirements, repository rules and merge/review gates.

For a **local stdio GitHub server**, append `--features=mcp_apps_disable_form_deferral` to the server arguments (preserving any existing feature list). For a **remote GitHub server**, the documented request header is:

```http
X-MCP-Features: mcp_apps_disable_form_deferral
```

The flag keeps MCP App result cards/views enabled while executing write calls directly instead of initially deferring to an input form. A restart/reconnect and fresh session verification are needed to establish effective behavior; this research did not perform either or make a GitHub write. [S1–S3]

## What creates the form

- MCP Apps is enabled by default. GitHub exposes `_meta.ui` for clients advertising `io.modelcontextprotocol/ui`. `create_pull_request`, `update_pull_request` and `issue_write` are documented form-backed tools. [S1]
- `shouldDeferToForm()` requires all of: opt-out flag absent, UI-capable client, call not already submitted by the UI, and all supplied parameters representable by that form. If false, the ordinary handler executes directly. [S2]
- `NewToolResultAwaitingFormSubmission()` intentionally returns `IsError: true`, structured `status: awaiting_user_submission`, and a reason saying the operation has **not** been performed. Its comment says the form submits directly and `ui/update-model-context` later communicates the real outcome. This is server write deferral, not proof of an executed GitHub mutation or proof the host successfully rendered the widget. [S4]
- `ui_get` is a read-only, **app-only visibility** helper for labels, assignees, milestones, branches, issue fields and reviewers. Its source explicitly keeps it outside the agent tool list while letting app views call it. Missing `ui_get` in the model-visible schema does not, by itself, establish a broken connection or authorization. It is not a submission/approval API. [S5]

**Do not use internal `_ui_submitted` markers, irrelevant extra arguments, browser clicks, or another credential path to force an already-deferred operation through.** The documented server feature is the supported delegation control; an in-flight pending form remains pending until explicitly resolved or abandoned by its real host/user flow.

## Separate the three controls

| Layer | What it controls | What it does not prove |
|---|---|---|
| User task authorization | Which GitHub action, repository/branch and scope are permitted | That the operation executed or host approval was granted |
| Codex tool approval | Whether the host asks before calling a tool; separately configurable by the host | That GitHub server form deferral is disabled |
| GitHub MCP form deferral | Whether an otherwise allowed PR/issue write is handed to a form first | OAuth grant, credential permissions, branch-rule compliance, review approval or merge authorization |

The upstream GitHub docs/source above establish the third layer. They do **not** establish which Codex configuration is active on this machine, or how a product surface labelled “GitHub integration” is connected. A display label is insufficient attribution: check effective MCP server identity/transport and the actual result metadata. Treat that UI's origin as **UNVERIFIED** until bound to the configured server/session. This report intentionally does not prescribe a global no-approval mode.

## Community corroboration (reports, not universal guarantees)

- [#3442: forms despite “Allow all”](https://github.com/github/github-mcp-server/issues/3442) reports the exact distinction between host “Allow all” and GitHub form deferral. A [community follow-up](https://github.com/github/github-mcp-server/issues/3442#issuecomment-6030650746) reports success with the documented feature header after reconnecting VS Code; it is a self-labelled AI-generated user report, not a maintainer guarantee or a Codex validation.
- [#3962: create_pull_request empty/disappearing form in Claude.ai](https://github.com/github/github-mcp-server/issues/3962) reports an unhydrated form and deferral result. This demonstrates client compatibility concerns, not a reason to assume the PR was created.
- A GitHub issue search also returned a Codex desktop report describing `IsError: true` being classified as failure and the MCP App being hidden. The report is useful corroboration of a possible rendering mismatch, but is not proof of the installed build here. No local rendering or mutation test was run.

## Recommended next action

1. Confirm whether the operation uses the configured **local v2.3.0 server** or a different hosted connector; preserve explicit `UNVERIFIED` attribution if not established.
2. With the user's explicit configuration-change authorization, use the supported **local argument** or **remote header** appropriate to that actual transport. Preserve other features and credentials; do not switch transports merely to escape a denial.
3. Restart/reconnect the affected MCP host. Verify fresh server identity/tool visibility without writes first.
4. On the next separately authorized PR operation, bind owner/repo/base/head and content, inspect existing PRs to avoid duplicates, observe the real result, and read back the created PR before reporting success.
5. If a separate Codex approval dialog persists, diagnose that independent host policy rather than repeatedly changing GitHub settings. Keep OAuth, destructive confirmations, review approval, branch protection and merge gates intact.

## Primary-source receipts

The GitHub MCP release API confirmed v2.3.0 was published on 2026-11-24 and immutable. Tagged file reads resolved to commit `f0f676878c5fe6e06862bf6c4361fdf8f976ea48`. Searches run against default-branch code were used only as locators; core conclusions were verified with explicit v2.3.0 reads.

- **S1** [v2.3.0 Server Configuration Guide, MCP Apps](https://github.com/github/github-mcp-server/blob/f0f676878c5fe6e06862bf6c4361fdf8f976ea48/docs/server-configuration.md#mcp-apps). Blob SHA `25c641153edf99c5a0b1b30d81ecabc7b6647a3d`.
- **S2** [UI capability and shouldDeferToForm source](https://github.com/github/github-mcp-server/blob/f0f676878c5fe6e06862bf6c4361fdf8f976ea48/pkg/github/ui_capability.go). Blob SHA `a46a8bb842601034dacf77fdf812114b6ce798a0`.
- **S3** [Feature flag constant and user-controllable allowlist](https://github.com/github/github-mcp-server/blob/f0f676878c5fe6e06862bf6c4361fdf8f976ea48/pkg/github/feature_flags.go). Blob SHA `9a134f6d0585419e7d235b87d83c337a4a10e01a`. This flag is accepted via `--features`, feature headers or feature URL input; it need not rely on Insiders mode.
- **S4** [Awaiting-form result source](https://github.com/github/github-mcp-server/blob/f0f676878c5fe6e06862bf6c4361fdf8f976ea48/pkg/utils/result.go). Blob SHA `99c37602bc7fb8034d1e468b1f9eddc6aeca3905`.
- **S5** [UIGet source, read-only annotation and app-only visibility](https://github.com/github/github-mcp-server/blob/f0f676878c5fe6e06862bf6c4361fdf8f976ea48/pkg/github/ui_tools.go). Blob SHA `03673efd62bd7149c8914477e835649e06dabf16`.
- **S6** [v2.3.0 immutable release](https://github.com/github/github-mcp-server/releases/tag/v2.3.0).

Verification boundary: `DIRECT_MCP` CodeGraph context gate and GitHub read/search calls; documentation-only output. External library lookup via Context7: N/A, because exact first-party tagged source/docs were read through GitHub MCP. No focused unit/typecheck/UI suite is applicable to this standalone research document. No production proof or external write authorization is claimed.