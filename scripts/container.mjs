import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const adminUser =
  process.env.KITSUNEGATE_ADMIN_USER ||
  process.env.RELAYDECK_ADMIN_USER ||
  'kitsunegate';
const adminPassword =
  process.env.KITSUNEGATE_ADMIN_PASSWORD ||
  process.env.RELAYDECK_ADMIN_PASSWORD;
if (!adminPassword)
  throw new Error(
    'KITSUNEGATE_ADMIN_PASSWORD is required; refusing to start an unprotected dashboard.',
  );
const webGroup = Number(
  execFileSync('id', ['-g', 'www-data'], { encoding: 'utf8' }).trim(),
);
const passwordFile = '/run/kitsunegate/nginx.htpasswd';
const passwordHash = execFileSync('openssl', ['passwd', '-6', '-stdin'], {
  input: adminPassword + '\n',
  encoding: 'utf8',
}).trim();
fs.writeFileSync(passwordFile, `${adminUser}:${passwordHash}\n`, {
  mode: 0o600,
});

fs.chownSync(passwordFile, process.getuid(), webGroup);
fs.chmodSync(passwordFile, 0o640);

const nginxVersion = spawnSync('nginx', ['-v'], {
  encoding: 'utf8',
}).stderr?.trim();
const children = {
  api: spawn(process.execPath, ['server/index.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, KITSUNEGATE_WEB_GID: String(webGroup) },
  }),
  dashboard: spawn(process.execPath, ['dist/standalone/server.js'], {
    stdio: 'inherit',
    env: { ...process.env, HOST: '127.0.0.1', PORT: '3000' },
  }),
};

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of Object.values(children)) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 8000).unref();
}

function supervise(name, child) {
  const version = name === 'nginx' ? nginxVersion : process.version;
  child.on('error', (error) => {
    console.error(`Failed to start ${name}`, error);
    stop(1);
  });
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(
        `${new Date().toISOString()} ${name} pid=${child.pid} version=${version} exited code=${code ?? 'null'} signal=${signal ?? 'none'}`,
      );
      stop(code || 1);
    }
  });
}

process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

for (const [name, child] of Object.entries(children)) supervise(name, child);

function listening(options) {
  return new Promise((resolve) => {
    const socket = net.createConnection(options);
    const finish = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

// The deployment may mount a site-specific nginx.conf. Gate both upstreams
// here so even those installations cannot forward to a missing socket.
const deadline = Date.now() + 90_000;
while (!stopping) {
  const ready = await Promise.all([
    listening({ path: process.env.KITSUNEGATE_API_SOCKET }),
    listening({ host: '127.0.0.1', port: 3000 }),
  ]);
  if (stopping) break;
  if (ready.every(Boolean)) {
    children.nginx = spawn('nginx', ['-g', 'daemon off;'], {
      stdio: 'inherit',
    });
    supervise('nginx', children.nginx);
    break;
  }
  if (Date.now() > deadline) {
    console.error('Management upstreams did not start in time.');
    stop(1);
    break;
  }
  await delay(100);
}
