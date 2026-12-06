# Codex AGENTS.md, MCP use, and long-context behavior

Research date: 2026-11-26 (Asia/Shanghai).

## Findings

### Instruction discovery and size

The Codex guide describes two scopes. At the Codex-home scope, it selects the first non-empty file: `AGENTS.override.md`, otherwise `AGENTS.md`. At project scope, it walks from the detected project root to the current working directory; each directory contributes at most one file, preferring `AGENTS.override.md`, then `AGENTS.md`, then a configured fallback. Those project files are concatenated root-to-leaf, so the nearer file is later in the prompt. This is a path-based chain, not a single project file and not a selector for arbitrary sections. [Official AGENTS.md guide](https://developers.openai.com/codex/guides/agents-md)

The default `project_doc_max_bytes` is 32 KiB for the combined project-instruction content. It can be raised in `config.toml`; the current guide demonstrates `65536`. The setting is project-document budget, not a per-file excerpt/section selector. The first-party config schema describes it as the maximum total bytes of project instruction content, and the loader returns no project instructions when it is set to zero. The global Codex-home instruction loader is separate and tries the override then base file without using this project budget. [Guide](https://developers.openai.com/codex/guides/agents-md) · [config schema](https://github.com/openai/codex/blob/5148e3d6421c3adb9991b712b85f973ac33b9e50/codex-rs/core/config.schema.json) · [project loader](https://github.com/openai/codex/blob/5148e3d6421c3adb9991b712b85f973ac33b9e50/codex-rs/core/src/agents_md.rs) · [global loader](https://github.com/openai/codex/blob/5148e3d6421c3adb9991b712b85f973ac33b9e50/codex-rs/codex-home/src/instructions/mod.rs)

Therefore, a large project chain can hit the 32 KiB cap and lose/truncate project guidance depending on the loader path. Even below the cap, all included text consumes context. The global file is not bounded by `project_doc_max_bytes` in the current first-party loader. The config setting does not trim the global file or select only one section from it.

### Narrowing always-loaded material

The supported project-side narrowing mechanism is directory scope: put specialized rules in nested instruction files so they apply to work whose current directory is under that path. Keep rules that must govern every repo task in a short root file; do not assume Codex discovers every nested file merely because a task edits a file below it—the documented chain follows the current working directory. The per-directory override replaces the same-directory candidate, while parent/global instructions remain earlier in the chain. [Official AGENTS.md guide](https://developers.openai.com/codex/guides/agents-md)

Skills offer progressive disclosure: Codex initially has names/descriptions (and paths), then reads the full `SKILL.md` when it chooses a skill. The initial catalog has its own budget; increasing `skills.max_context_tokens` affects that catalog, not the full skill body. This is suitable for detailed procedures used only on matching tasks, but critical invariants still need a concise always-on reminder. [Official skills guide](https://developers.openai.com/codex/skills/)

The community has an open request to skip or replace global `AGENTS.md` for a single child-agent run (#63339, CLI 0.171.0), and another request to prevent a changed global file from being re-sent in full during a session (#63341). These are user reports/feature requests, not released configuration capabilities. Separate `CODEX_HOME` is reported as a workaround, with the tradeoff of keeping its auth/config/MCP/skills in sync. [#63339](https://github.com/openai/codex/issues/63339) · [#63341](https://github.com/openai/codex/issues/63341)

### Long-context and MCP distinction

An instruction-loading problem and a model-follow-through problem are different. The official MCP guide explains configuring servers/tools; it does not promise that the model will invoke a configured MCP tool on every turn. It also documents the MCP initialization `instructions` field as server-wide guidance alongside tools, and recommends keeping its first 512 characters self-contained so the important usage guidance is available when Codex decides how to use that server. This is a concise, tool-adjacent place for workflow cues, not an invocation guarantee. If a tool is present but not called, that is not by itself proof that `AGENTS.md` failed to load. If the tool vanishes or errors after compaction, investigate MCP/session/tool state separately from prompt adherence. [Official MCP guide](https://developers.openai.com/codex/mcp/)

Upstream has merged targeted context-preservation work. PR #44675 refreshes global instructions at model-request boundaries and adds resume/fork/compaction tests; it does not guarantee the model will follow every loaded instruction or preserve the active task perfectly. PR #39192 preserves MCP resource-origin provenance across compaction/restart; that is not a general guarantee that all MCP tools or catalogs remain available. [#44675](https://github.com/openai/codex/pull/44675) · [#39192](https://github.com/openai/codex/pull/39192)

Open community reports describe active-task abandonment following explicit `contextCompaction` events (#58708), compaction summaries containing external-model tool-call text (#55508), and inconsistent AGENTS.md adherence (#58369). They demonstrate reported failure modes, not a confirmed universal root cause or proof that long AGENTS.md files cause all such failures. [#58708](https://github.com/openai/codex/issues/58708) · [#55508](https://github.com/openai/codex/issues/55508) · [#58369](https://github.com/openai/codex/issues/58369)

## Practical conclusion

Long AGENTS.md content can contribute by consuming prompt budget or exceeding the project-doc budget, but available evidence does not support “AGENTS.md length alone” as the explanation for MCP non-use after compaction. For diagnosis, compare a fresh session with the same task to the same session after compaction: first verify the applicable instruction chain and project byte budget, then check whether the MCP tool remains available, then whether it was called successfully. Keep a short must-follow rule in the always-on chain; move task-specific detail to scoped project instructions or Skills. Raising the 32 KiB project budget is appropriate only if required project guidance is actually being cut; it increases the amount of project text sent, not the model's reliability.

No repository configuration, instruction file, or MCP server was changed during this research.
