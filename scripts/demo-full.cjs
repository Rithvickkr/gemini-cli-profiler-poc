/**
 * demo-full.cjs — One-command end-to-end demo
 *
 * Usage: node scripts/demo-full.cjs
 *
 * Runs the ENTIRE pipeline in one command:
 *   1. Spawns demo-leak.cjs as an EXTERNAL process with --inspect
 *   2. Captures 3 snapshots via CDP WebSocket (cross-process)
 *   3. Diffs snapshots with 3-snapshot technique + noise filtering
 *   4. Generates Perfetto memory trace
 *   5. Finds retainer chains for leaked constructors (GC root → leak path)
 *   6. Captures CPU profile (Profiler.start/stop via CDP)
 *   7. Converts CPU profile to Perfetto flame chart
 *   8. Prints summary of all output files
 *
 * KEY ADVANTAGE: This demonstrates external process profiling via CDP WebSocket.
 * Competitors using node:inspector can only profile the SAME process — this proves
 * the actual GSoC architecture works end-to-end.
 *
 * Zero npm dependencies.
 */

'use strict';

const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

// ANSI colors
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

const INSPECT_PORT = 9230;
const SNAPSHOT_COUNT = 3;
const INTERVAL_SEC = 3;
const SCRIPTS_DIR = __dirname;
const OUTPUT_DIR = path.join(SCRIPTS_DIR, '..', 'demo-output');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Poll /json endpoint until the inspect server is ready
 */
function waitForInspect(port, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function poll() {
      if (Date.now() - start > timeoutMs) {
        reject(new Error('Timed out waiting for inspect on port ' + port));
        return;
      }
      const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => {
          try {
            const targets = JSON.parse(data);
            if (targets.length > 0) resolve(targets[0]);
            else setTimeout(poll, 200);
          } catch { setTimeout(poll, 200); }
        });
      });
      req.on('error', () => setTimeout(poll, 200));
      req.setTimeout(1000, () => { req.destroy(); setTimeout(poll, 200); });
    }
    poll();
  });
}

async function main() {
  console.log('');
  console.log(`${BOLD}${CYAN}========================================${RESET}`);
  console.log(`${BOLD}${CYAN}  Gemini CLI Profiler POC — Full Demo${RESET}`);
  console.log(`${BOLD}${CYAN}========================================${RESET}`);
  console.log('');
  console.log(`${DIM}This demo spawns an external leaky process, connects via CDP WebSocket,`);
  console.log(`captures 3 heap snapshots, diffs them, generates a Perfetto memory trace,`);
  console.log(`then CPU-profiles the same process and generates a Perfetto flame chart.${RESET}`);
  console.log(`${DIM}Unlike node:inspector (same-process only), this uses CDP over TCP —`);
  console.log(`the same architecture needed for profiling any external Node.js process.${RESET}`);
  console.log('');

  // Step 1: Spawn leaky process
  console.log(`${BOLD}[1/8]${RESET} Spawning leaky process with --inspect=${INSPECT_PORT}...`);
  const leaky = fork(
    path.join(SCRIPTS_DIR, 'demo-leak.cjs'),
    [],
    {
      execArgv: [`--inspect=${INSPECT_PORT}`],
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    }
  );

  // Capture stderr for status but don't flood stdout
  leaky.stderr.on('data', (chunk) => {
    const line = chunk.toString().trim();
    if (line.includes('[leak]')) {
      process.stderr.write(`  ${DIM}${line}${RESET}\n`);
    }
  });

  // Ensure cleanup on exit
  const cleanup = () => {
    if (!leaky.killed) leaky.kill();
    process.exit();
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  try {
    // Step 2: Wait for inspect to be ready
    console.log(`${DIM}  Waiting for debugger...${RESET}`);
    await waitForInspect(INSPECT_PORT);
    console.log(`${GREEN}  Debugger ready on port ${INSPECT_PORT}${RESET}`);

    // Let the leak accumulate for a bit
    console.log(`${DIM}  Letting leak accumulate for 3s...${RESET}`);
    await sleep(3000);

    // Step 3: Capture 3 snapshots via CDP
    console.log('');
    console.log(`${BOLD}[2/8]${RESET} Capturing ${SNAPSHOT_COUNT} snapshots (${INTERVAL_SEC}s apart, GC between)...`);

    if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

    const { execFileSync } = require('node:child_process');
    execFileSync(process.execPath, [
      path.join(SCRIPTS_DIR, 'take-snapshot.cjs'),
      '--port', String(INSPECT_PORT),
      '--count', String(SNAPSHOT_COUNT),
      '--interval', String(INTERVAL_SEC),
      '--output-dir', OUTPUT_DIR,
    ], { stdio: 'inherit' });

    // Step 4: Diff snapshots
    console.log('');
    console.log(`${BOLD}[3/8]${RESET} Analyzing snapshots (3-snapshot technique + noise filtering)...`);

    execFileSync(process.execPath, [
      path.join(SCRIPTS_DIR, 'compare-snapshots.cjs'),
      '--dir', OUTPUT_DIR,
      '--top', '10',
    ], { stdio: 'inherit' });

    // Step 5: Generate Perfetto memory trace
    console.log(`${BOLD}[4/8]${RESET} Generating Perfetto memory trace...`);

    const summaryPath = path.join(OUTPUT_DIR, 'diff_summary.json');
    const tracePath = path.join(OUTPUT_DIR, 'memory_trace.json');

    if (fs.existsSync(summaryPath)) {
      execFileSync(process.execPath, [
        path.join(SCRIPTS_DIR, 'snapshot-to-perfetto.cjs'),
        '--input', summaryPath,
        '--output', tracePath,
      ], { stdio: 'inherit' });
    }

    // Step 6: Retainer chain analysis
    console.log('');
    console.log(`${BOLD}[5/8]${RESET} Analyzing retainer chains (why objects can't be GC'd)...`);

    if (fs.existsSync(summaryPath)) {
      execFileSync(process.execPath, [
        path.join(SCRIPTS_DIR, 'retainer-analysis.cjs'),
        '--file', path.join(OUTPUT_DIR, 'snapshot_2.heapsnapshot'),
        '--diff', summaryPath,
        '--depth', '6',
        '--chains', '2',
        '--samples', '3',
      ], { stdio: 'inherit' });
    }

    // Step 7: CPU profiling
    console.log('');
    console.log(`${BOLD}[6/8]${RESET} CPU profiling (5s via CDP Profiler.start/stop)...`);

    const cpuProfilePath = path.join(OUTPUT_DIR, 'cpu_profile.cpuprofile');
    execFileSync(process.execPath, [
      path.join(SCRIPTS_DIR, 'cpu-profiler.cjs'),
      '--port', String(INSPECT_PORT),
      '--duration', '5',
      '--top', '10',
      '--output', cpuProfilePath,
    ], { stdio: 'inherit' });

    // Step 8: Convert CPU profile to Perfetto flame chart
    console.log(`${BOLD}[7/8]${RESET} Converting CPU profile to Perfetto flame chart...`);

    const cpuTracePath = path.join(OUTPUT_DIR, 'cpu_trace.json');
    if (fs.existsSync(cpuProfilePath)) {
      execFileSync(process.execPath, [
        path.join(SCRIPTS_DIR, 'cpuprofile-to-perfetto.cjs'),
        '--input', cpuProfilePath,
        '--output', cpuTracePath,
      ], { stdio: 'inherit' });
    }

    // Step 9: Summary
    console.log('');
    console.log(`${BOLD}[8/8]${RESET} Done!`);
    console.log('');
    console.log(`${BOLD}${GREEN}========================================${RESET}`);
    console.log(`${BOLD}${GREEN}  Output files:${RESET}`);
    console.log(`${GREEN}========================================${RESET}`);

    const files = fs.readdirSync(OUTPUT_DIR);
    files.forEach(f => {
      const stat = fs.statSync(path.join(OUTPUT_DIR, f));
      const size = (stat.size / 1024).toFixed(0);
      console.log(`  ${CYAN}${f}${RESET}  ${DIM}(${size} KB)${RESET}`);
    });

    console.log('');
    console.log(`${BOLD}To view traces in Perfetto:${RESET}`);
    console.log(`  Open ${CYAN}https://ui.perfetto.dev${RESET}`);
    console.log('');
    console.log(`  ${BOLD}Memory leak trace:${RESET}  ${CYAN}${tracePath}${RESET}`);
    console.log(`    → Heap Growth counters + anomaly bars per leaked constructor`);
    console.log('');
    console.log(`  ${BOLD}CPU flame chart:${RESET}     ${CYAN}${cpuTracePath}${RESET}`);
    console.log(`    → Expand "cpu-profiler-poc" → "CPU Flame Chart" thread`);
    console.log('');
    console.log(`${DIM}Key: Both memory AND CPU profiling targeted an EXTERNAL process (PID ${leaky.pid}) via CDP WebSocket.`);
    console.log(`node:inspector only works same-process — this proves the cross-process architecture for both domains.${RESET}`);
    console.log('');

  } finally {
    // Kill leaky process
    if (!leaky.killed) leaky.kill();
  }
}

main().catch((err) => {
  console.error(`${RED}FATAL: ${err.message}${RESET}`);
  process.exit(1);
});
