export function localMcpClientSnippets(cliPath: string) {
  const command = `node "${cliPath}" mcp`;

  return [
    {
      title: 'Claude Code (todos tus proyectos)',
      code: `claude mcp add --scope user recallforge -- ${command}`,
    },
    {
      title: 'Codex CLI (todos tus proyectos)',
      code: `codex mcp add recallforge -- ${command}`,
    },
    {
      title: 'Claude Desktop, Cursor, VS Code, Windsurf y otros clientes MCP (archivo JSON)',
      code: JSON.stringify({ mcpServers: { recallforge: { command: 'node', args: [cliPath, 'mcp'] } } }, null, 2),
    },
  ];
}
