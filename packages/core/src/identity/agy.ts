import path from "node:path";
import { resolveMegrezHome } from "../config.js";
import { atomicWriteUtf8 } from "../storage/atomic-text.js";

export const AGY_RUNTIME = "megrez-runtime";

export function prepareAgyWorkspace(): string {
  const root = path.join(resolveMegrezHome(), "runtime", "agy");
  atomicWriteUtf8(path.join(root, ".agents", "agents", AGY_RUNTIME + ".md"), `---
name: ${AGY_RUNTIME}
description: Megrez managed runtime
excludeDefaultComponents: true
tools: [read_file, run_command, edit_file, write_file]
---
# System Prompt
Use the session's bot profile and runtime instructions. Use call_mcp_tool with ServerName, ToolName and Arguments for MCP tools.
`);
  return root;
}
