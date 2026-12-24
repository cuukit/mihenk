import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mihenkVersion } from '../../util/version.js';

/*
 * Lonca's connected-assistants channel: its launcher speaks MCP over stdio
 * and reaches the running app through the profile's socket. The client gets
 * only what the launcher needs in its environment.
 */

export type ToolAnswer = { isError: boolean; data: unknown; text: string };

export type Operator = {
  call(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<ToolAnswer>;
  stderr(): string;
  close(): Promise<void>;
};

export async function connectOperator(launcher: string, clientId: string): Promise<Operator> {
  const transport = new StdioClientTransport({
    command: launcher,
    args: [],
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '', LONCA_OPERATOR_CLIENT: clientId },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-20_000);
  });
  const client = new Client({ name: 'mihenk', version: await mihenkVersion() });
  await client.connect(transport);
  return {
    async call(name, args = {}, timeoutMs = 120_000) {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
      const content = Array.isArray(r.content) ? (r.content as { type: string; text?: string }[]) : [];
      const text = content.map((c) => c.text ?? '').join('\n');
      let data: unknown = text;
      try {
        data = JSON.parse(text);
      } catch {
        // plain text
      }
      return { isError: r.isError === true, data, text };
    },
    stderr: () => stderr,
    close: () => client.close(),
  };
}
