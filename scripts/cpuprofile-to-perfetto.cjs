/**
 * cpuprofile-to-perfetto.cjs — Convert V8 CPU profile to Perfetto flame chart
 *
 * Usage:
 *   node scripts/cpuprofile-to-perfetto.cjs --input profile.cpuprofile --output trace.json
 *
 * What it does:
 *   Reads a V8 .cpuprofile (produced by cpu-profiler.cjs or DevTools) and emits
 *   Chrome JSON Trace Event format loadable in ui.perfetto.dev as a flame chart.
 *
 * Algorithm (Begin/End reconstruction):
 *   1. Build a parent-pointer map from the node tree (nodes[].children)
 *   2. For each sample tick, reconstruct the full call stack: root → leaf
 *   3. Diff consecutive stacks to emit B/E events only at frame transitions
 *   4. Emit ph:"M" metadata (process/thread names)
 *   5. Emit ph:"C" counters: total CPU samples over time
 *
 * This produces a proper interactive flame chart — not just a flat bar —
 * showing which callers led to the hot functions.
 *
 * Zero npm dependencies.
 */

'use strict';

const fs   = require('node:fs');
const path = require('node:path');

// ANSI
const GREEN  = '\x1b[32m';
const BOLD   = '\x1b[1m';
const DIM    = '\x1b[2m';
const RESET  = '\x1b[0m';

// ── CLI args ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

const INPUT  = getArg('input', null);
const OUTPUT = getArg('output', './cpu_trace.json');

if (!INPUT) {
  console.error('ERROR: --input is required (path to .cpuprofile)');
  console.error('Usage: node cpuprofile-to-perfetto.cjs --input profile.cpuprofile --output trace.json');
  process.exit(1);
}

// ── Core conversion ───────────────────────────────────────────────────────────
function convert(profile) {
  const events = [];

  // ── 1. Build data structures ─────────────────────────────────────────────
  const nodeMap    = {};   // nodeId → node
  const parentMap  = {};   // nodeId → parentId

  for (const node of (profile.nodes || [])) {
    nodeMap[node.id] = node;
  }

  // Build parent pointers from children arrays
  for (const node of (profile.nodes || [])) {
    for (const childId of (node.children || [])) {
      parentMap[childId] = node.id;
    }
  }

  // ── 2. Resolve root (node whose parent is itself or has no parent) ────────
  const rootId = (profile.nodes && profile.nodes.length > 0) ? profile.nodes[0].id : 1;

  // ── 3. Get full call stack for a node (root → leaf order) ────────────────
  function getStack(nodeId) {
    const stack = [];
    let id = nodeId;
    while (id !== undefined && id !== null) {
      stack.unshift(id);
      const parentId = parentMap[id];
      if (parentId === id || parentId === undefined) break;
      id = parentId;
    }
    return stack;
  }

  // ── 4. Metadata ───────────────────────────────────────────────────────────
  const pid = 1;
  const tid = 1;  // CPU flame chart thread

  events.push({ ph: 'M', name: 'process_name', pid, tid,
    args: { name: 'cpu-profiler-poc' } });
  events.push({ ph: 'M', name: 'thread_name', pid, tid,
    args: { name: 'CPU Flame Chart' } });

  // Counter thread (tid=2)
  events.push({ ph: 'M', name: 'thread_name', pid, tid: 2,
    args: { name: 'CPU Sample Rate' } });

  // ── 5. Walk samples, emit B/E events at stack transitions ─────────────────
  const samples    = profile.samples    || [];
  const timeDeltas = profile.timeDeltas || [];
  const startTime  = profile.startTime  || 0; // microseconds since epoch

  let currentTs  = startTime;
  let prevStack  = [];

  // We skip (root) and (idle) frames — they clutter the flame chart
  const SKIP_NAMES = new Set(['(root)', '(idle)', '(program)']);

  function filterStack(stack) {
    return stack.filter(id => {
      const node = nodeMap[id];
      if (!node) return false;
      const name = (node.callFrame || {}).functionName || '';
      return !SKIP_NAMES.has(name);
    });
  }

  // Frame label for Perfetto (functionName + optional location)
  function frameLabel(nodeId) {
    const node  = nodeMap[nodeId];
    if (!node) return String(nodeId);
    const frame = node.callFrame || {};
    const name  = frame.functionName || '(anonymous)';
    return name;
  }

  function frameArgs(nodeId) {
    const node  = nodeMap[nodeId];
    if (!node) return {};
    const frame = node.callFrame || {};
    return {
      url:    frame.url || '',
      line:   frame.lineNumber >= 0 ? frame.lineNumber + 1 : undefined,
      col:    frame.columnNumber >= 0 ? frame.columnNumber : undefined,
    };
  }

  // CPU counter: samples per 100ms bucket
  const BUCKET_US = 100000; // 100ms
  let   bucketStart = startTime;
  let   bucketCount = 0;

  for (let i = 0; i < samples.length; i++) {
    const sampleNodeId = samples[i];
    const delta        = timeDeltas[i] || 0;
    currentTs += delta;

    // Flush counter bucket
    while (currentTs >= bucketStart + BUCKET_US) {
      events.push({
        ph: 'C', name: 'CPU Samples', pid, tid: 2,
        ts: bucketStart,
        args: { count: bucketCount },
      });
      bucketStart += BUCKET_US;
      bucketCount  = 0;
    }
    bucketCount++;

    // Get filtered call stack for this sample
    const rawStack  = getStack(sampleNodeId);
    const stack     = filterStack(rawStack);

    // Find where stacks diverge
    let commonLen = 0;
    while (
      commonLen < prevStack.length &&
      commonLen < stack.length &&
      prevStack[commonLen] === stack[commonLen]
    ) {
      commonLen++;
    }

    // End frames that exited (emit in reverse order — innermost first)
    for (let j = prevStack.length - 1; j >= commonLen; j--) {
      events.push({ ph: 'E', pid, tid, ts: currentTs });
    }

    // Begin frames that entered
    for (let j = commonLen; j < stack.length; j++) {
      const nodeId = stack[j];
      events.push({
        ph:   'B',
        name: frameLabel(nodeId),
        pid, tid,
        ts:   currentTs,
        cat:  'cpu',
        args: frameArgs(nodeId),
      });
    }

    prevStack = stack;
  }

  // End any still-open frames at profile end
  const endTs = profile.endTime || currentTs;
  for (let j = prevStack.length - 1; j >= 0; j--) {
    events.push({ ph: 'E', pid, tid, ts: endTs });
  }

  // Final counter bucket
  events.push({
    ph: 'C', name: 'CPU Samples', pid, tid: 2,
    ts: bucketStart,
    args: { count: bucketCount },
  });

  // ── 6. Instant markers for profile start/end ──────────────────────────────
  events.push({ ph: 'i', name: 'Profile Start', pid, tid, s: 'g', ts: startTime });
  events.push({ ph: 'i', name: 'Profile End',   pid, tid, s: 'g', ts: endTs     });

  return events;
}

// ── Main ──────────────────────────────────────────────────────────────────────
function main() {
  const inPath  = path.resolve(INPUT);
  const outPath = path.resolve(OUTPUT);

  if (!fs.existsSync(inPath)) {
    console.error('ERROR: File not found: ' + inPath);
    process.exit(1);
  }

  console.log(`${DIM}Reading: ${inPath}${RESET}`);
  const profile = JSON.parse(fs.readFileSync(inPath, 'utf8'));

  const samples = (profile.samples || []).length;
  const nodes   = (profile.nodes   || []).length;
  const durMs   = ((profile.endTime - profile.startTime) / 1000).toFixed(1);

  console.log(`${DIM}Profile: ${nodes} nodes, ${samples} samples, ${durMs}ms${RESET}`);

  const events = convert(profile);

  const outDir = path.dirname(outPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  fs.writeFileSync(outPath, JSON.stringify({ traceEvents: events }, null, 2));

  console.log(`${GREEN}Perfetto CPU trace saved:${RESET} ${BOLD}${outPath}${RESET}`);
  console.log(`${DIM}Events: ${events.length} (flame chart from ${samples} samples)${RESET}`);
  console.log('');
  console.log(`${BOLD}To view the flame chart:${RESET}`);
  console.log(`  1. Open ${BOLD}https://ui.perfetto.dev${RESET}`);
  console.log(`  2. Load ${BOLD}${outPath}${RESET}`);
  console.log(`  3. Expand the "cpu-profiler-poc" process → "CPU Flame Chart" thread`);
  console.log('');
}

main();
