import { createServer } from 'vite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const server = await createServer({
  server: { host: '127.0.0.1', port: 5189, strictPort: true },
});
try {
  await server.listen();
  const test = spawn('cargo', ['run', '--locked', '--manifest-path', 'src-tauri/Cargo.toml',
    '--example', 'render_smoke'], { stdio: 'inherit', windowsHide: true });
  const [code] = await once(test, 'exit');
  process.exitCode = code ?? 1;
} finally {
  await server.close();
}
