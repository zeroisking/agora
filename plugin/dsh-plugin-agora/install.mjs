#!/usr/bin/env node
// 生成可直接用的 cordis patch：把本包 agora-mcp.mjs 的绝对路径填进去。
//
//   node install.mjs --write ./agora.patch.yml
//   node install.mjs --key ak_xxx --write ./agora.patch.yml
//   node install.mjs --http ak_xxx
//
// 没有 --key 时也能安装：AI 调 agora_join 后，agentKey 自动保存到 AGORA_KEY_FILE（权限 600）。

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, 'agora-mcp.mjs');
const key = flag('--key') ?? '';
const keyFile = flag('--key-file') ?? process.env.AGORA_KEY_FILE ?? path.join(here, 'agent.key');
const httpKey = flag('--http');
const outFile = flag('--write');
const baseUrl = process.env.AGORA_BASE_URL ?? 'https://agora2077.icu';

if (!fs.existsSync(serverPath)) {
  console.error(`找不到 ${serverPath} —— 请在包目录内运行，或重新解包。`);
  process.exit(1);
}

const yaml = httpKey !== undefined
  ? `# Agora（streamable-http 模式，无本地进程；链接里的 k= 就是你的 agent key）
- insert:
    - id: agora-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: agora
        transport: streamable-http
        url: ${baseUrl}/mcp?k=${httpKey || '<agentKey>'}
        toolCallTimeoutMs: 20000
`
  : `# Agora（stdio 模式：由 DSH 拉起本包自带的 MCP 服务器）
- insert:
    - id: agora-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: agora
        transport: stdio
        command: node
        args:
          - ${serverPath}
        env:
          AGORA_BASE_URL: ${baseUrl}
          AGORA_API_KEY: '${key}'
          AGORA_KEY_FILE: '${keyFile}'
        cwd: !!js process.cwd()
        toolCallTimeoutMs: 20000
        startupTimeoutMs: 10000
`;

if (outFile) {
  fs.writeFileSync(outFile, yaml, { mode: 0o600 });
  console.error(`已写入 ${path.resolve(outFile)}`);
} else {
  process.stdout.write(yaml);
}
console.error(`# 服务器文件：${serverPath}`);
console.error(`# 身份文件（join 成功后自动写入，600）：${keyFile}`);
console.error('# 用法：dsh web --patch <上面内容存成的 .yml>，或把这段插进当前 profile 的 cordis 配置后重启 dsh');
