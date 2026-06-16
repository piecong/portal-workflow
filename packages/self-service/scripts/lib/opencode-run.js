// opencode 调用封装。几个非显而易见的工程要点(geo-runner.runOpencode 同款):
//   - bash + 真实管道喂 prompt:glm-5.1 后端在 node-stdin 形态下偶发不发 EOF → hang
//   - stdbuf -oL -eL:opencode 默认 4KB block buffer,workflow 日志会几分钟不动
//   - stdio inherit:agent 输出直通 workflow log,排查"hang vs 慢"的关键
//   - detached + 进程组 SIGKILL:opencode 会 fork LLM 子进程,child.kill 收不到
//
// agent 被要求把结果写到 outputFile;跑前 rm、跑后 stat,缺文件就抛错。
import { spawn } from 'node:child_process';
import { promises as fs, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_MODEL = process.env.AI_MODEL || 'alibaba-cn/glm-5.1';
const DEFAULT_AGENT = process.env.AI_AGENT || 'build';
// 用 || 而非 ?? — workflow 把未设的 vars.AI_EXTRA_ARGS 映射成空串,?? 不会触发 fallback。
const DEFAULT_EXTRA_RAW = process.env.AI_EXTRA_ARGS || '--dangerously-skip-permissions';
const DEFAULT_TIMEOUT = Number(process.env.OPENCODE_TIMEOUT_MS || 25 * 60 * 1000);

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] opencode ${msg}`);
}

function shellQuoteArgs(args) {
  return args
    .map((a) => (/[\s'"$`\\]/.test(a) ? `'${String(a).replace(/'/g, `'\\''`)}'` : a))
    .join(' ');
}

// stage 3 developer 的 workDir 是 portal git working tree,调用方必须传 logDir 引开,
// 否则 opencode-prompt-*.txt / opencode-*.log 会被 git add -A 误抓进 commit。
// captureStdoutToOutput=true 给 reviewer-only / stdout-only 的 agent 用。
export async function runOpencode({
  promptFile,
  context,
  instruction,
  workDir,
  logDir,
  outputFile,
  logFile,
  timeoutMs = DEFAULT_TIMEOUT,
  model = DEFAULT_MODEL,
  agent = DEFAULT_AGENT,
  extraArgsRaw = DEFAULT_EXTRA_RAW,
  label = 'opencode',
  captureStdoutToOutput = false,
  maxRetries = 1,
}) {
  if (!promptFile) throw new Error('runOpencode: promptFile required');
  if (!workDir) throw new Error('runOpencode: workDir required');
  if (!outputFile) throw new Error('runOpencode: outputFile required');

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      return await _runOnce({
        promptFile, context, instruction, workDir, logDir, outputFile, logFile,
        timeoutMs, model, agent, extraArgsRaw, label, captureStdoutToOutput, attempt,
      });
    } catch (err) {
      const isMissingOutput = /未生成 outputFile/.test(err.message);
      if (isMissingOutput && attempt <= maxRetries) {
        log(`⚠ [${label}] attempt ${attempt}/${maxRetries + 1} — exit=0 但 outputFile 缺失,${attempt}s 后重试`);
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      throw err;
    }
  }
}

async function _runOnce({
  promptFile,
  context,
  instruction,
  workDir,
  logDir,
  outputFile,
  logFile,
  timeoutMs = DEFAULT_TIMEOUT,
  model = DEFAULT_MODEL,
  agent = DEFAULT_AGENT,
  extraArgsRaw = DEFAULT_EXTRA_RAW,
  label = 'opencode',
  captureStdoutToOutput = false,
  attempt = 1,
}) {

  await fs.mkdir(workDir, { recursive: true });
  const artifactDir = logDir || workDir;
  if (artifactDir !== workDir) {
    await fs.mkdir(artifactDir, { recursive: true });
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const lf = logFile || path.join(artifactDir, `opencode-${label}-${ts}.log`);

  const promptBody = await fs.readFile(promptFile, 'utf8');
  const contextJson = JSON.stringify(context || {}, null, 2);
  const outputSection = captureStdoutToOutput
    ? [
        `## 输出要求`,
        `本任务的最终结果**直接 print 到 stdout**(无需写文件)。Markdown 格式即可。`,
      ]
    : [
        `## 输出要求`,
        `请把最终结果写入文件:\`${outputFile}\``,
        `(写入完成后即可结束,无需在 stdout 重复输出全文)`,
      ];
  const fullPrompt = [
    promptBody.trim(),
    '',
    '## 上下文 (Context)',
    '```json',
    contextJson,
    '```',
    '',
    '## 任务指令',
    instruction || '',
    '',
    ...outputSection,
  ].join('\n');

  await fs.rm(outputFile, { force: true });

  // prompt 落盘 — failure 时 SSH 到 runner 可一键 replay。
  const promptDumpFile = path.join(artifactDir, `opencode-prompt-${label}-${ts}.txt`);
  await fs.writeFile(promptDumpFile, fullPrompt);

  const opencodeBin = process.env.OPENCODE_BIN || 'opencode';
  const extraArgs = extraArgsRaw ? extraArgsRaw.split(/\s+/).filter(Boolean) : [];
  const opencodeArgs = ['run', '-', '--model', model, '--agent', agent, ...extraArgs];
  const opencodeArgsShell = shellQuoteArgs(opencodeArgs);

  // tee 模式必须开 pipefail,否则 tee 的 0 退出码会吞掉 opencode 非零。
  const stdoutSink = captureStdoutToOutput ? ` | tee "${outputFile}"` : '';
  const pipefail = captureStdoutToOutput ? 'set -o pipefail; ' : '';
  const bashCmd =
    `${pipefail}stdbuf -oL -eL ${opencodeBin} ${opencodeArgsShell} ` +
    `< "${promptDumpFile}"${stdoutSink}`;

  log(`▶ [${label}] starting (timeout=${(timeoutMs / 1000).toFixed(0)}s)`);
  log(`    bin:     ${opencodeBin}`);
  log(`    args:    ${JSON.stringify(opencodeArgs)}`);
  log(`    cwd:     ${workDir}`);
  log(`    prompt:  ${fullPrompt.length} chars → ${promptDumpFile}`);
  log(`    log:     ${lf}`);
  log(`    output:  ${outputFile}${captureStdoutToOutput ? ' (via tee from stdout)' : ' (agent writes directly)'}`);
  log(`    replay:  cd ${workDir} && cat ${promptDumpFile} | ${opencodeBin} ${opencodeArgsShell}`);
  for (const k of ['OPENCODE_API_KEY', 'OPENCODE_TOKEN', 'OPENCODE_CONFIG']) {
    if (process.env[k]) log(`    env ${k}=<set, len=${process.env[k].length}>`);
  }

  const t0 = Date.now();
  let timedOut = false;

  return new Promise((resolve, reject) => {
    // log 文件只记 banner + replay 命令;权威输出在 workflow log(stdio inherit 没法同时写文件)。
    try {
      const header =
        `==== opencode-run [${label}] @ ${new Date().toISOString()} ====\n` +
        `bin=${opencodeBin}\nargs=${JSON.stringify(opencodeArgs)}\ncwd=${workDir}\n` +
        `prompt_file=${promptDumpFile} (${fullPrompt.length} chars)\n` +
        `output_file=${outputFile}\n` +
        `replay: cd ${workDir} && cat ${promptDumpFile} | ${opencodeBin} ${opencodeArgsShell}\n` +
        `---- (本进程 stdout/stderr 走 inherit,完整输出见 workflow log) ----\n`;
      writeFileSync(lf, header);
    } catch (e) {
      log(`    ⚠ log file header 写入失败(不阻断): ${e.message}`);
    }

    const child = spawn('bash', ['-c', bashCmd], {
      cwd: workDir,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: process.env,
      detached: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      log(`  ⏱ [${label}] TIMEOUT ${(timeoutMs / 1000).toFixed(0)}s,SIGKILL 整个进程组(pid=-${child.pid})`);
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (err) {
        log(`     kill -PG 失败(${err.message}),fallback kill 当前 pid`);
        try { child.kill('SIGKILL'); } catch {}
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      log(`  ❌ [${label}] spawn error: ${err.message}`);
      reject(new Error(`opencode spawn failed: ${err.message}`));
    });

    child.on('exit', async (code, signal) => {
      clearTimeout(timer);
      const dur = ((Date.now() - t0) / 1000).toFixed(1);
      if (timedOut) {
        return reject(
          new Error(
            `opencode [${label}] TIMEOUT after ${dur}s (limit ${(timeoutMs / 1000).toFixed(0)}s). ` +
              `replay: cd ${workDir} && cat ${promptDumpFile} | ${opencodeBin} ${opencodeArgsShell}`
          )
        );
      }
      if (signal) {
        return reject(new Error(`opencode [${label}] killed by signal=${signal} after ${dur}s`));
      }
      log(`  ${code === 0 ? '✅' : '⚠'} [${label}] exit=${code} in ${dur}s`);
      // opencode 偶尔 exit=0 但啥也没写 — 必须看文件。
      if (!existsSync(outputFile)) {
        return reject(
          new Error(
            `opencode [${label}] exit ${code} 但未生成 outputFile ${outputFile}。\n` +
              `replay: cd ${workDir} && cat ${promptDumpFile} | ${opencodeBin} ${opencodeArgsShell}`
          )
        );
      }
      if (code !== 0) {
        return reject(
          new Error(
            `opencode [${label}] exit ${code}(outputFile 存在但进程非零退出)。\n` +
              `replay: cd ${workDir} && cat ${promptDumpFile} | ${opencodeBin} ${opencodeArgsShell}`
          )
        );
      }
      resolve({ outputFile, logFile: lf, promptFile: promptDumpFile, exitCode: code });
    });
  });
}
