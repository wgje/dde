# Docker MCP assessment

Research date: 2026-11-25 (Asia/Shanghai).

## Verified official capabilities

Docker MCP Toolkit is a Docker Desktop management interface for containerized MCP servers. It offers catalog discovery, runtime/dependency packaging, and profiles containing server collections for different projects or environments. The reviewed UI guide describes Docker Desktop 4.62 and later; this is a UI version boundary, not proof that older versions lack MCP support. The page labels Toolkit availability as Beta.

Source: https://docs.docker.com/ai/mcp-catalog-and-toolkit/toolkit/

MCP Gateway acts as a centralized proxy. Clients connect to the Gateway, which handles server lifecycle, routing, authentication, credential injection, and profile selection. It starts a server container when required if that server is not already running. The documentation describes restricted privileges, network/resource controls, logging, and call tracing. Container isolation does not itself establish safe external API permissions.

Source: https://docs.docker.com/ai/mcp-catalog-and-toolkit/mcp-gateway/

Toolkit also documents Dynamic MCP, allowing agents to discover, add, and compose servers during conversations. This is optional functionality and changes the tool set available to an agent.

Source: https://docs.docker.com/ai/mcp-catalog-and-toolkit/toolkit/

The Gateway guide distinguishes the open-source Gateway from its Docker AI Governance offering, which the current page calls invite-only. These should not be conflated.

Source: https://docs.docker.com/ai/mcp-catalog-and-toolkit/mcp-gateway/

## Practical assessment for this workspace

A reasonable use is consolidating several third-party, locally executed MCP servers into profiles to reduce repeated installation and client configuration. Benefits are strongest when dependencies or environments frequently conflict.

For DDE's existing CodeGraph/NanoFlow integration, migration would require validating exact-root routing, Windows-to-container paths, index ownership, wrapper environment, and lifecycle behavior against the repository's current AGENTS.md contract. There is no verified benefit from replacing that existing route merely to add Docker.

Existing hosted connectors do not automatically become more capable through Docker. Account authorization and each MCP server's exposed tools still determine which actions are possible.

This research did not verify the machine's Docker installation, Codex-to-Gateway compatibility, startup latency, memory usage, or any successful tool invocation. No installation, authentication, or MCP configuration changes were performed. Docker MCP Toolkit is primarily a way to run/manage MCP servers; operating arbitrary Docker workloads requires an appropriate tool/server or the Docker CLI separately.

## Suggested adoption scope

If local MCP management becomes burdensome, evaluate a separate profile with one low-risk server and verify connection, tool calls, logs, and permissions before expanding. Keep existing project-specific CodeGraph routing intact during evaluation.
