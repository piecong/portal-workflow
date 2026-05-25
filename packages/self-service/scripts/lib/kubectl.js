// kubectl + 子进程 helper (从 openEuler-portal-mirror/scripts/lib/kubectl.js 移植)
import { spawn } from 'node:child_process';

export function log(msg) {
  process.stderr.write(String(msg).replace(/\n+$/, '') + '\n');
}

export function ghaNotice(msg) {
  if (process.env.GITHUB_ACTIONS) process.stdout.write(`::notice::${msg}\n`);
  log(msg);
}

export function run(cmd, args, { input, env, check = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, {
      env: env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d.toString('utf-8')));
    p.stderr.on('data', (d) => (stderr += d.toString('utf-8')));
    p.on('error', reject);
    p.on('close', (rc) => {
      if (check && rc !== 0) {
        reject(
          new Error(
            `command failed (${rc}): ${cmd} ${args.join(' ')}\nstdout: ${stdout}\nstderr: ${stderr}`
          )
        );
        return;
      }
      resolve({ rc, stdout, stderr });
    });
    if (input != null) {
      p.stdin.write(input);
    }
    p.stdin.end();
  });
}

export async function kubectl(args, { ns, input, check = false } = {}) {
  const full = [];
  if (ns != null) full.push('-n', ns);
  return run('kubectl', [...full, ...args], { input, check });
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
