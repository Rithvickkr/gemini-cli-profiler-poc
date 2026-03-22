/**
 * take-snapshot.cjs — Capture V8 heap snapshots from an external Node.js process
 *
 * Usage:
 *   Single:  node take-snapshot.cjs --port 9229 --output ./heap.heapsnapshot
 *   Multi:   node take-snapshot.cjs --port 9229 --count 3 --interval 5 --output-dir ./snapshots
 *
 * Connects via CDP WebSocket, triggers HeapProfiler.takeHeapSnapshot,
 * assembles chunks, and writes snapshot files. Forces GC between captures.
 *
 * Zero npm dependencies — uses cdp-client.cjs for CDP communication.
 *
 * Note: Production version would stream chunks to disk via fs.createWriteStream
 * instead of buffering in memory. For POC, buffering is fine for snapshots < ~100MB.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const CDPClient = require('./cdp-client.cjs');

// ANSI colors
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

// --- Argument parsing ---
const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

const port = parseInt(getArg('port', '9229'), 10);
const count = parseInt(getArg('count', '1'), 10);
const interval = parseInt(getArg('interval', '5'), 10);
const outputDir = getArg('output-dir', null);
const output = getArg('output', null);

if (isNaN(port) || port < 1 || port > 65535) {
  console.error('ERROR: Invalid port number');
  console.error('Usage: node take-snapshot.cjs --port 9229 [--count 3 --interval 5 --output-dir ./snapshots]');
  process.exit(1);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function captureOne(client, outputPath, label) {
  // Production version streams chunks to disk via fs.createWriteStream
  const chunks = [];
  let chunkCount = 0;

  const chunkHandler = (params) => {
    chunks.push(params.chunk);
    chunkCount++;
    if (chunkCount % 100 === 0) {
      process.stderr.write(`  ${DIM}Received ${chunkCount} chunks...${RESET}\r`);
    }
  };

  client.on('HeapProfiler.addHeapSnapshotChunk', chunkHandler);

  console.log(`${CYAN}${label}${RESET} Taking heap snapshot...`);

  const timeout = setTimeout(() => {
    console.error('TIMEOUT: Snapshot capture did not complete within 30s');
    client.disconnect();
    process.exit(2);
  }, 30000);

  await client.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  clearTimeout(timeout);

  // Remove handler to avoid duplicate chunks on next capture
  const handlers = client._listeners.get('HeapProfiler.addHeapSnapshotChunk');
  if (handlers) {
    const idx = handlers.indexOf(chunkHandler);
    if (idx !== -1) handlers.splice(idx, 1);
  }

  const snapshotData = chunks.join('');
  fs.writeFileSync(outputPath, snapshotData, 'utf8');
  const sizeMB = (Buffer.byteLength(snapshotData, 'utf8') / 1024 / 1024).toFixed(1);

  // Get heap stats
  let heapUsed = '';
  try {
    const result = await client.send('Runtime.evaluate', {
      expression: 'JSON.stringify(process.memoryUsage())',
      returnByValue: true,
    });
    const mem = JSON.parse(result.result.value);
    heapUsed = ` | Heap: ${(mem.heapUsed / 1024 / 1024).toFixed(1)} MB`;
  } catch { /* non-critical */ }

  console.log(`${GREEN}${label}${RESET} Saved: ${BOLD}${path.basename(outputPath)}${RESET} (${sizeMB} MB, ${chunkCount} chunks${heapUsed})`);
  return outputPath;
}

async function main() {
  // Discover and connect
  console.log(`${DIM}Discovering debugger on port ${port}...${RESET}`);
  let target;
  try {
    target = await CDPClient.discover(port);
  } catch (err) {
    console.error('ERROR: ' + err.message);
    console.error('SUGGESTION: Ensure the target process was started with --inspect=' + port);
    process.exit(1);
  }
  console.log(`Found target: ${CYAN}${target.title || target.url || target.id}${RESET}`);

  const client = new CDPClient();
  try {
    await client.connect(target.webSocketDebuggerUrl);
  } catch (err) {
    console.error('ERROR: ' + err.message);
    process.exit(1);
  }

  await client.send('HeapProfiler.enable');

  const savedPaths = [];

  if (count > 1) {
    // Multi-snapshot mode
    const dir = path.resolve(outputDir || `./snapshots-${Date.now()}`);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    for (let i = 0; i < count; i++) {
      const label = `[${i + 1}/${count}]`;
      const outPath = path.join(dir, `snapshot_${i}.heapsnapshot`);
      savedPaths.push(await captureOne(client, outPath, label));

      if (i < count - 1) {
        // Force GC between snapshots to reduce noise
        console.log(`${DIM}  Forcing GC...${RESET}`);
        await client.send('HeapProfiler.collectGarbage');
        console.log(`${DIM}  Waiting ${interval}s before next snapshot...${RESET}`);
        await sleep(interval * 1000);
      }
    }

    console.log('');
    console.log(`${BOLD}All ${count} snapshots saved to: ${dir}${RESET}`);
  } else {
    // Single snapshot mode
    const outPath = path.resolve(output || `./heap-${Date.now()}.heapsnapshot`);
    savedPaths.push(await captureOne(client, outPath, '[1/1]'));
  }

  await client.send('HeapProfiler.disable').catch(() => {});
  client.disconnect();
}

main().catch((err) => {
  console.error('FATAL: ' + err.message);
  process.exit(1);
});
