// opencode 调用统一封装
//
// 关键工程要点(对齐 geo-develop/scripts/execute-fix-runs.js 的 runOpencode):
//
//   1. 用 bash + 真实管道喂 prompt:`cat $promptFile | opencode run - ...`
//      (不要用 node 的 child.stdin.write —— glm-5.1 后端在 node-pipe 形态下偶发不发送 EOF,
//       opencode 进入"等输入"死等,workflow 看到的现象是 hang。)
//
//   2. stdbuf -oL -eL:强制 opencode stdout/stderr 行缓冲,
//      否则 4KB block buffer 让 workflow 日志好几分钟不动 → 误以为挂了。
//
//   3. stdio: ['ignore', 'inherit', 'inherit']:opencode 输出直通 workflow log,
//      reviewer 在 GHA Actions 页面实时能看到 agent 在干嘛 —— 这是排查"hang vs 慢"的关键。
//      (旧版 stdio:'pipe' + 自己写 log 文件,workflow log 是空的,只有跑完之后才能看,踩过坑)
//
//   4. detached: true + 进程组 SIGKILL:opencode 可能 fork 子进程跑 LLM 调用,
//      普通 child.kill 收不到,必须 process.kill(-pid, 'SIGKILL') 杀整个进程组。
//
//   5. tee 到 log 文件(可选):workflow log 之外,本地也留一份方便事后翻;
//      但 prompt 文件 + log 文件都落盘,SSH 到 runner 可以 `cat prompt | opencode ...` 一键 replay。
//
// agent prompt 拼接策略:
//   [agent prompt 主体]
//   ## 上下文 (Context)  ```json ...```
//   ## 任务指令          <task-specific instruction>
//   ## 输出要求          请把最终结果写入文件 `<outputFile>`
//
// agent 被明确要求"必须把结果写到 outputFile",所以本函数:
//   - 跑前先 rm outputFile(避免误以为成功)
//   - 跑后检查文件存在
//   - 不存在 → 抛 Error,带 workflow log 末尾片段方便排查
//
// 超时:默认 25 分钟(geo-develop 同款,大仓 grep + LLM 思考累计可能到十几分钟)
import { spawn } from 'node:child_process';
import { promises as fs, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_MODEL = process.env.AI_MODEL || 'alibaba-cn/glm-5.1';
const DEFAULT_AGENT = process.env.AI_AGENT || 'build';
// 注意用 || 而非 ?? — workflow 把 vars.AI_EXTRA_ARGS 未设时常映射为 ''(空串),?? 不会触发 fallback
const DEFAULT_EXTRA_RAW = process.env.AI_EXTRA_ARGS || '--dangerously-skip-permissions';
const DEFAULT_TIMEOUT = Number(process.env.OPENCODE_TIMEOUT_MS || 25 * 60 * 1000);

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] opencode ${msg}`);
}

// 把 args 数组拼成 shell-safe 字符串(用单引号包,转义内部单引号)
function shellQuoteArgs(args) {
  return args
    .map((a) => (/[\s'"$`\\]/.test(a) ? `'${String(a).replace(/'/g, `'\\''`)}'` : a))
    .join(' ');
}

/**
 * 跑一次 opencode。
 *
 * @param {object} opts
 * @param {string} opts.promptFile - 主 prompt 文件 (.github/agents/*.md)
 * @param {object} opts.context - 上下文对象,JSON 序列化注入
 * @param {string} opts.instruction - 任务指令 (告诉 agent 把结果写到 outputFile 这种)
 * @param {string} opts.workDir - 工作目录 (opencode CWD)
 * @param {string} [opts.logDir] - prompt dump 文件 + log 文件落盘目录,默认 = workDir。
 *                  当 workDir 是 portal git working tree 时(stage 3 developer),应当显式传
 *                  workDir(issueNumber)(即 $HOME/portal-workflow-data/work/<N>/),否则
 *                  opencode-prompt-*.txt / opencode-*.log 会被 git add -A 误抓进 commit。
 * @param {string} opts.outputFile - agent 必须写入的文件绝对路径
 * @param {string} [opts.logFile] - 完整日志文件路径(优先级高于 logDir);不传则用 logDir/opencode-<ts>.log
 * @param {number} [opts.timeoutMs] - 默认 25 分钟
 * @param {string} [opts.label] - 日志里用的短标签,例如 'requirement' / 'design'
 * @param {boolean} [opts.captureStdoutToOutput] - 若为 true,用 tee 把 stdout 也写到 outputFile
 *                  (给 reviewer-only / 只输出到 stdout 的 agent 用)
 * @returns {Promise<{outputFile: string, logFile: string, promptFile: string, exitCode: number}>}
 */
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
}) {
  if (!promptFile) throw new Error('runOpencode: promptFile required');
  if (!workDir) throw new Error('runOpencode: workDir required');
  if (!outputFile) throw new Error('runOpencode: outputFile required');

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

  // 提前删旧的 outputFile,避免误以为成功
  await fs.rm(outputFile, { force: true });

  // prompt 落盘 —— failure 时 SSH 到 runner 可以一键 replay。
  // 落 artifactDir(默认 = workDir;若 workDir 是 portal git tree,调用方传 logDir 引开)
  const promptDumpFile = path.join(artifactDir, `opencode-prompt-${label}-${ts}.txt`);
  await fs.writeFile(promptDumpFile, fullPrompt);

  const opencodeBin = process.env.OPENCODE_BIN || 'opencode';
  const extraArgs = extraArgsRaw ? extraArgsRaw.split(/\s+/).filter(Boolean) : [];
  const opencodeArgs = ['run', '-', '--model', model, '--agent', agent, ...extraArgs];
  const opencodeArgsShell = shellQuoteArgs(opencodeArgs);

  // 组装 bash 命令:
  //   stdbuf -oL -eL opencode run - --model X --agent Y ... < $promptFile [ | tee $outputFile ]
  // - stdbuf 行缓冲 → workflow 日志实时可见
  // - 真实 shell pipe 喂 prompt → 避免 node-stdin 的偶发 hang
  // - captureStdoutToOutput=true 时 tee 写 outputFile;开 pipefail 防止 tee 0 退出码吞掉 opencode 非零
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
  // 关键 env 透传(opencode 模型/网关认证常依赖这些)
  for (const k of ['OPENCODE_API_KEY', 'OPENCODE_TOKEN', 'OPENCODE_CONFIG']) {
    if (process.env[k]) log(`    env ${k}=<set, len=${process.env[k].length}>`);
  }

  const t0 = Date.now();
  let timedOut = false;

  return new Promise((resolve, reject) => {
    // 写一条 log file header,后续 stdout/stderr 走 inherit(workflow log)— log 文件
    // 主要靠下面这个 banner + bash 的 stdout(被 inherit 没法同时写文件,这是 trade-off)
    // 若严格要 log 文件 + workflow log 并行,可以再 wrap 一层 `| tee log`,但会侵入 captureStdoutToOutput
    // 互斥逻辑,目前 trade-off:workflow log 是权威,本地 log 仅记 banner + replay 命令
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
      // 必须看 outputFile 是否存在:opencode 偶尔 exit=0 但啥也没写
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
