#!/usr/bin/env node
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const HOST_VERSION = '0.3.0';
const SDK_VERSION = '2.3.0';

const HELP_TEXT = `ego-browser Linux reference host ${HOST_VERSION} (upstream SDK ${SDK_VERSION})

Usage:
  ego-browser skill                     Print the usage guide for this ego lite version
  ego-browser nodejs [-e script]        Run a browser automation script via stdin or -e
  ego-browser --version                 Print host and bundled SDK versions
  ego-browser help                      Show this help message
`;

function invalidArgument(message) {
  return Object.assign(new TypeError(message), { error_code: 'EGO_INVALID_ARGUMENT' });
}

if (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
  process.stdout.write(HELP_TEXT);
  process.exit(0);
}

if (argv[0] === 'skill') {
  if (argv.length !== 1) {
    process.stderr.write('Usage: ego-browser skill\n');
    process.exit(2);
  }
  const skillPath = path.join(root, 'sdk/ego-browser/SKILL.md');
  if (!fs.existsSync(skillPath)) {
    process.stderr.write(`Usage guide not found: ${skillPath}\n`);
    process.exit(1);
  }
  const guide = fs.readFileSync(skillPath, 'utf8');
  const compat = fs.readFileSync(path.join(root, 'COMPATIBILITY.md'), 'utf8').trim();
  // Keep the upstream end-of-guide sentinel as the final line so agents can verify complete output.
  const endMarker = /\n(\[ego-browser:skill\] end of guide[^\n]*)\s*$/;
  if (endMarker.test(guide)) {
    process.stdout.write(guide.replace(endMarker, `\n\n${compat}\n\n$1\n`));
  } else {
    process.stdout.write(`${guide}\n${compat}\n`);
  }
  process.exit(0);
}

if (argv[0] === '--version') {
  process.stdout.write(`ego-browser Linux reference host ${HOST_VERSION}; upstream SDK ${SDK_VERSION}\n`);
  process.exit(0);
}

const inline = argv.length === 3 && ['-e', '--eval'].includes(argv[1]);
if (argv[0] !== 'nodejs' || (argv.length !== 1 && !inline)) {
  process.stderr.write('Usage: ego-browser skill | ego-browser help | ego-browser --version | ego-browser nodejs [-e script] <<\'JS\' ... JS\n');
  process.exit(2);
}

const launch = spawnSync('/usr/bin/python3', [path.join(root, 'start-browser.py'), '--prepare'], { encoding: 'utf8', timeout: 47000, maxBuffer: 16384 });
if (launch.status !== 0) {
  process.stderr.write('Linux browser startup failed: ' + String(launch.stderr || launch.error?.message || 'launcher exited unexpectedly').slice(0, 1000));
  process.exit(1);
}
const config = JSON.parse(launch.stdout);
process.env.EGO_BROWSER_STATE_DIR = config.stateDir;
globalThis.EGO_BROWSER_OUTPUT_DIR = config.outputDir;

let nextId = 1;
let selectedSpace;
let selectedTarget;
let buffer = '';
const pending = new Map();
const socket = net.createConnection(config.socketPath);
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
socket.setEncoding('utf8');
socket.on('data', chunk => {
  buffer += chunk;
  if (buffer.length > 32 * 1024 * 1024) { socket.destroy(new Error('Browser response exceeded the host limit')); return; }
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let value;
    try { value = JSON.parse(line); } catch { socket.destroy(new Error('Invalid browser response')); return; }
    if (value.kind === 'cdp') {
      try { globalThis.ego?.onCDPMessage?.(JSON.stringify(value.message)); } catch {}
    } else {
      const request = pending.get(value.id);
      if (!request) continue;
      pending.delete(value.id);
      clearTimeout(request.timer);
      if (value.error) request.reject(Object.assign(new Error(value.error.message), { error_code: value.error.error_code }));
      else request.resolve(value.result);
    }
  }
});
socket.on('error', () => {});
socket.once('close', () => {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(Object.assign(new Error('Browser host disconnected'), { error_code: 'EGO_TASK_HOST_DISCONNECTED' }));
  }
  pending.clear();
});

function call(method, args = []) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Object.assign(new Error('Browser host request timed out: ' + method), { error_code: 'EGO_OPERATION_FAILED' }));
    }, 30000);
    pending.set(id, { resolve, reject, timer });
    socket.write(JSON.stringify({ id, method, args, spaceId: selectedSpace, targetId: selectedTarget }) + '\n');
  });
}

const ego = {};
const RPC_METHODS = [
  'getBrowserVersion', 'listProfiles', 'listTaskSpaces', 'createTaskSpace',
  'claimTaskSpace', 'createTab', 'listTabs', 'snapshot', 'handOffTaskSpace',
  'takeOverTaskSpace', 'completeTaskSpace', 'closeTaskSpace',
  'animationHighlightMouseToPosition', 'setAgentTaskState',
];
for (const method of RPC_METHODS) {
  ego[method] = async (...args) => {
    const result = await call(method, args);
    if (['createTaskSpace', 'claimTaskSpace'].includes(method) && result && typeof result.id === 'number') {
      selectedSpace = result.id;
      selectedTarget = undefined;
    }
    if (method === 'createTab' && result?.targetId) selectedTarget = result.targetId;
    return result;
  };
}
ego.useTaskSpace = (...args) => {
  if (args.length !== 1 || !Number.isSafeInteger(args[0])) throw invalidArgument('Task-space id must be an integer');
  selectedSpace = args[0];
  selectedTarget = undefined;
  return selectedSpace;
};
ego.sendCDPMessage = message => {
  if (typeof message !== 'string') throw invalidArgument('CDP message must be a JSON string');
  const packet = JSON.parse(message);
  void call('cdp', [packet]).then(response => {
    if (!response.error && packet.method === 'Target.activateTarget') selectedTarget = packet.params?.targetId;
    ego.onCDPMessage?.(JSON.stringify(response));
  }, error => ego.onSendCDPMessageError?.(error.message ?? message, error.error_code ?? 'EGO_CDP_SEND_FAILED'));
};
// Used only by the narrowly patched Linux clipboard branch of the pinned SDK.
ego.beginClipboardTransaction = async input => {
  const transaction = await call('clipboard.begin', [input]);
  return { finish: () => call('clipboard.finish', [transaction.id]) };
};
globalThis.ego = ego;

try {
  const host = await call('getBrowserVersion');
  if (!/^linux-host:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(host.browserInstanceId ?? '')) {
    throw new Error('Browser host instance identity is unavailable');
  }
  ego.browserInstanceId = host.browserInstanceId;
  const sdk = await import('./sdk/index.js');
  sdk.installEgoSdk(globalThis);
  try {
    process.exitCode = await sdk.runMain({ argv: [], ...(inline ? { stdinText: argv[2] } : {}) });
  } finally {
    await sdk.disposeEgoSdk(globalThis);
  }
} catch (error) {
  process.stderr.write(`${error.error_code ? error.error_code + ': ' : ''}${error.message}\n`);
  process.exitCode = 1;
} finally {
  socket.end();
}
