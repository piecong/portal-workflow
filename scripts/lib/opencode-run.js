// opencode 调用统一封装
//
// agent prompt 拼接策略 (与 openEuler-portal-mirror/.github/actions/run-agent 一致):
//   [agent prompt 主体]
//   上下文:
//   <context-json>
//   指令:
//   <task-specific instruction>
//
// agent 在主 prompt 里被明确指示"必须把结果写到 outputFile",所以本函数只
// 校验文件确实存在,内容由调用方读。
//
// 超时:默认 25 分钟 (与 geo-develop OPENCODE_TIMEOUT_MS 对齐)
// 失败处理:抛 Error,带 stderr 尾部 200 字方便 issue 评论排查
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const DEFAULT_MODEL = process.env.AI_MODEL || 'alibaba-cn/glm-5';
const DEFAULT_AGENT = process.env.AI_AGENT || 'build';
const DEFAULT_EXTRA = (process.env.AI_EXTRA_ARGS || '--dangerously-skip-permissions').split(/\s+/).filter(Boolean);
const DEFAULT_TIMEOUT = Number(process.env.OPENCODE_TIMEOUT_MS || 25 * 60 * 1000);

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] opencode ${msg}`);
}

/**
 * 跑一次 opencode。
 *
 * @param {object} opts
 * @param {string} opts.promptFile - 主 prompt 文件 (.github/agents/*.md)
 * @param {object} opts.context - 上下文对象,JSON 序列化注入
 * @param {string} opts.instruction - 任务指令 (告诉 agent 把结果写到 outputFile 这种)
 * @param {string} opts.workDir - 工作目录 (opencode CWD)
 * @param {string} opts.outputFile - agent 必须写入的文件绝对路径
 * @param {string} [opts.logFile] - opencode stdout/stderr 日志路径,默认 $workDir/opencode-<ts>.log
 * @param {number} [opts.timeoutMs] - 默认 25 分钟
 * @returns {Promise<{outputFile: string, logFile: string}>}
 */
export async function runOpencode({
  promptFile,
  context,
  instruction,
  workDir,
  outputFile,
  logFile,
  timeoutMs = DEFAULT_TIMEOUT,
  model = DEFAULT_MODEL,
  agent = DEFAULT_AGENT,
  extraArgs = DEFAULT_EXTRA,
}) {
  if (!promptFile) throw new Error('runOpencode: promptFile required');
  if (!workDir) throw new Error('runOpencode: workDir required');
  if (!outputFile) throw new Error('runOpencode: outputFile required');

  await fs.mkdir(workDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const lf = logFile || path.join(workDir, `opencode-${ts}.log`);

  const promptBody = await fs.readFile(promptFile, 'utf8');
  const contextJson = JSON.stringify(context || {}, null, 2);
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
    `## 输出要求`,
    `请把最终结果写入文件:\`${outputFile}\``,
    `(写入完成后即可结束,无需在 stdout 重复输出全文)`,
  ].join('\n');

  // 提前删旧的 outputFile,避免误以为成功
  await fs.rm(outputFile, { force: true });

  const args = ['run', '-', '--model', model, '--agent', agent, ...extraArgs];
  log(`opencode ${args.join(' ')}  (work=${workDir}, out=${outputFile})`);

  return new Promise(async (resolve, reject) => {
    const fdLog = await fs.open(lf, 'a');
    const logWS = fdLog.createWriteStream();
    logWS.write(`==== opencode-run @ ${new Date().toISOString()} ====\n`);
    logWS.write(`--- PROMPT ---\n${fullPrompt.slice(0, 4000)}\n--- /PROMPT (truncated) ---\n\n`);

    const child = spawn('opencode', args, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    let stderrTail = '';
    child.stdout.on('data', (chunk) => logWS.write(chunk));
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString();
      stderrTail = (stderrTail + s).slice(-2000);
      logWS.write(chunk);
    });
    child.stdin.write(fullPrompt);
    child.stdin.end();

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      logWS.write(`\n!!! TIMEOUT ${timeoutMs}ms !!!\n`);
      logWS.close();
      reject(new Error(`opencode timeout after ${timeoutMs}ms (see ${lf})`));
    }, timeoutMs);

    child.on('close', async (code) => {
      clearTimeout(timer);
      logWS.write(`\n--- exit ${code} ---\n`);
      logWS.close();
      try {
        await fs.access(outputFile);
      } catch {
        return reject(
          new Error(
            `opencode exit ${code} 但未生成 outputFile ${outputFile}。stderr tail:\n${stderrTail.slice(-800)}`
          )
        );
      }
      if (code !== 0) {
        return reject(
          new Error(`opencode exit ${code} (outputFile 存在,但进程非零退出)。stderr tail:\n${stderrTail.slice(-800)}`)
        );
      }
      resolve({ outputFile, logFile: lf });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      logWS.write(`\n!!! spawn error: ${err.message} !!!\n`);
      logWS.close();
      reject(err);
    });
  });
}
