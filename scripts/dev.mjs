import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const children = [];
let stopping = false;

function stopTree(child) {
  if (!child.pid) return Promise.resolve();
  if (windows) {
    return new Promise((resolve) => {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      killer.once('error', resolve);
      killer.once('exit', resolve);
    });
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch (error) {
    if (error.code !== 'ESRCH') console.error(error.message);
  }
  return new Promise((resolve) => setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') console.error(error.message);
    }
    resolve();
  }, 1500));
}

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  console.log('\n[dev] Stopping Worker and Pages...');
  await Promise.all(children.map(stopTree));
  process.exitCode = code;
}

process.on('SIGINT', () => void shutdown(130));
process.on('SIGTERM', () => void shutdown(143));

if (!process.env.npm_execpath) {
  console.error('[dev] Start with npm run dev (npm.cmd run dev on Windows).');
  process.exitCode = 1;
} else {
  console.log('[dev] Starting Worker: http://127.0.0.1:8787');
  console.log('[dev] Starting Pages:  http://127.0.0.1:8788');
  console.log('[dev] Press Ctrl+C to stop both services.');
  for (const script of ['dev:worker', 'dev:web']) {
    const child = spawn(process.execPath, [process.env.npm_execpath, 'run', script], {
      // Isolate child consoles so Ctrl+C reaches this supervisor first.
      cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true,
    });
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    children.push(child);
    child.once('error', (error) => {
      console.error(`[dev] ${script}: ${error.message}`);
      void shutdown(1);
    });
    child.once('exit', (code, signal) => {
      if (stopping) return;
      console.error(`[dev] ${script} exited (${signal ?? code}); stopping both services.`);
      void shutdown(code || 1);
    });
  }
}
