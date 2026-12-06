import { describe, expect, it } from 'vitest';
import { localMcpClientSnippets } from '@/lib/mcp/client-config';

describe('MCP client setup snippets', () => {
  it('uses the client-specific commands for Claude Code and Codex', () => {
    const snippets = localMcpClientSnippets('/Users/Ada Lovelace/recall forge/dist/cli.mjs');

    expect(snippets[0].code).toBe(
      'claude mcp add --scope user recallforge -- node "/Users/Ada Lovelace/recall forge/dist/cli.mjs" mcp'
    );
    expect(snippets[1].code).toBe(
      'codex mcp add recallforge -- node "/Users/Ada Lovelace/recall forge/dist/cli.mjs" mcp'
    );
  });
});
