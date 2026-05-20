#!/usr/bin/env node
// CLI 包装 runOpencode,给 .github/actions/run-agent/action.yml 用。
import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import { runOpencode } from './opencode-run.js';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    prompt: { type: 'string' },
    'context-file': { type: 'string' },
    instruction: { type: 'string', default: '' },
    'work-dir': { type: 'string' },
    output: { type: 'string' },
    'timeout-ms': { type: 'string', default: '' },
  },
  strict: true,
});

if (!values.prompt || !values['work-dir'] || !values.output) {
  console.error('usage: run-agent-cli.mjs --prompt=<file> --work-dir=<dir> --output=<file> [--context-file=<file>] [--instruction=<str>] [--timeout-ms=<n>]');
  process.exit(2);
}

const ctx = values['context-file']
  ? JSON.parse(await fs.readFile(values['context-file'], 'utf8'))
  : {};

try {
  const r = await runOpencode({
    promptFile: values.prompt,
    context: ctx,
    instruction: values.instruction,
    workDir: values['work-dir'],
    outputFile: values.output,
    timeoutMs: values['timeout-ms'] ? Number(values['timeout-ms']) : undefined,
  });
  console.error(`✅ opencode 完成,output=${r.outputFile},log=${r.logFile}`);
} catch (e) {
  console.error(`❌ opencode 失败: ${e.message}`);
  process.exit(1);
}
