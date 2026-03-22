/**
 * compare-snapshots.cjs — Diff V8 heap snapshots with 3-snapshot leak detection
 *
 * Usage:
 *   2-snapshot: node compare-snapshots.cjs --baseline s1.heapsnapshot --current s2.heapsnapshot
 *   3-snapshot: node compare-snapshots.cjs --s1 s1.heapsnapshot --s2 s2.heapsnapshot --s3 s3.heapsnapshot
 *   Auto-dir:   node compare-snapshots.cjs --dir ./snapshots  (discovers snapshot_0/1/2.heapsnapshot)
 *
 * 3-snapshot algorithm: diff = (S3 - S1), filter out objects absent in S2 (transient).
 * Noise filtering: system types, 1KB floor, stable-count filter, cache-pattern filter.
 * Outputs colored table to stdout + JSON summary to file.
 *
 * Zero npm dependencies.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

// ANSI colors
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

// Resolve inputs — support 3 modes
let s1Path, s2Path, s3Path;
const dir = getArg('dir', null);

if (dir) {
  const d = path.resolve(dir);
  s1Path = path.join(d, 'snapshot_0.heapsnapshot');
  s3Path = fs.existsSync(path.join(d, 'snapshot_2.heapsnapshot'))
    ? path.join(d, 'snapshot_2.heapsnapshot')
    : path.join(d, 'snapshot_1.heapsnapshot');
  if (fs.existsSync(path.join(d, 'snapshot_1.heapsnapshot')) && fs.existsSync(path.join(d, 'snapshot_2.heapsnapshot'))) {
    s2Path = path.join(d, 'snapshot_1.heapsnapshot');
  }
} else {
  s1Path = getArg('s1', null) || getArg('baseline', null);
  s2Path = getArg('s2', null);
  s3Path = getArg('s3', null) || getArg('current', null);
}

const topN = parseInt(getArg('top', '10'), 10);

if (!s1Path || !s3Path) {
  console.error('ERROR: Need at least 2 snapshots');
  console.error('Usage: node compare-snapshots.cjs --dir ./snapshots');
  console.error('   or: node compare-snapshots.cjs --baseline s1.heapsnapshot --current s2.heapsnapshot');
  console.error('   or: node compare-snapshots.cjs --s1 s1.heapsnapshot --s2 s2.heapsnapshot --s3 s3.heapsnapshot');
  process.exit(1);
}

// --- Noise filters ---
const SYSTEM_TYPES = new Set([
  '(system)', '(compiled code)', '(code deopt data)', '(sliced string)',
  '(concatenated string)', '(internalized string)', '(feedback vector)',
  '(object shape)', '(hidden)', '(code)', '(synthetic)', '(bigint)',
]);
const SYSTEM_PATTERNS = [/^\(/, /^system \/ /, /^code for /];
const CACHE_PATTERNS = [/cache/i, /lru/i, /pool/i, /buffer.*pool/i];
const NOISE_FLOOR_BYTES = 1024; // 1KB
const STABLE_COUNT_THRESHOLD = 0.05; // 5% — filter if count delta < 5% of baseline

function isSystemType(name) {
  if (SYSTEM_TYPES.has(name)) return true;
  return SYSTEM_PATTERNS.some(p => p.test(name));
}

function isCachePattern(name) {
  return CACHE_PATTERNS.some(p => p.test(name));
}

// --- Snapshot parser ---
function parseSnapshot(filePath) {
  console.log(`${DIM}  Parsing: ${path.basename(filePath)}${RESET}`);
  const raw = fs.readFileSync(filePath, 'utf8');
  const snap = JSON.parse(raw);

  const meta = snap.snapshot.meta;
  const nodeFields = meta.node_fields;
  const nodeTypes = meta.node_types;
  const nodes = snap.nodes;
  const strings = snap.strings;

  const stride = nodeFields.length;
  const typeIdx = nodeFields.indexOf('type');
  const nameIdx = nodeFields.indexOf('name');
  const sizeIdx = nodeFields.indexOf('self_size');
  const typeNames = Array.isArray(nodeTypes[0]) ? nodeTypes[0] : [];

  const stats = new Map();
  let totalSize = 0;

  for (let i = 0; i < nodes.length; i += stride) {
    const typeIndex = nodes[i + typeIdx];
    const nameIndex = nodes[i + nameIdx];
    const selfSize = nodes[i + sizeIdx];
    const typeName = typeNames[typeIndex] || 'unknown';

    let ctor;
    if (typeName === 'object' || typeName === 'closure') {
      ctor = strings[nameIndex] || '(anonymous)';
    } else {
      ctor = '(' + typeName + ')';
    }

    totalSize += selfSize;
    if (!stats.has(ctor)) stats.set(ctor, { count: 0, totalSize: 0 });
    const s = stats.get(ctor);
    s.count++;
    s.totalSize += selfSize;
  }

  return { stats, totalSize, nodeCount: nodes.length / stride };
}

// --- Formatting ---
function formatSize(bytes) {
  const abs = Math.abs(bytes);
  if (abs >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (abs >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}
function padRight(s, n) { return s.length >= n ? s : s + ' '.repeat(n - s.length); }
function padLeft(s, n) { return s.length >= n ? s : ' '.repeat(n - s.length) + s; }
function formatNumber(n) { return n.toLocaleString('en-US'); }

function main() {
  const mode = s2Path ? '3-snapshot' : '2-snapshot';
  console.log(`${BOLD}=== Heap Snapshot Diff (${mode}) ===${RESET}`);

  const snap1 = parseSnapshot(s1Path);
  const snap3 = parseSnapshot(s3Path);
  const snap2 = s2Path ? parseSnapshot(s2Path) : null;

  // Compute raw deltas
  const allCtors = new Set([...snap1.stats.keys(), ...snap3.stats.keys()]);
  const rawDeltas = [];

  for (const ctor of allCtors) {
    const b = snap1.stats.get(ctor) || { count: 0, totalSize: 0 };
    const c = snap3.stats.get(ctor) || { count: 0, totalSize: 0 };
    const countDelta = c.count - b.count;
    const sizeDelta = c.totalSize - b.totalSize;

    if (countDelta === 0 && sizeDelta === 0) continue;

    rawDeltas.push({
      ctor, countDelta, sizeDelta,
      baselineCount: b.count, currentCount: c.count,
      baselineSize: b.totalSize, currentSize: c.totalSize,
    });
  }

  // Apply filters
  const filtered = rawDeltas.filter(d => {
    // 1. System type filter
    if (isSystemType(d.ctor)) return false;
    // 2. Cache/pool pattern filter
    if (isCachePattern(d.ctor)) return false;
    // 3. Noise floor: ignore if absolute size delta < 1KB
    if (Math.abs(d.sizeDelta) < NOISE_FLOOR_BYTES) return false;
    // 4. Stable-count filter: if count barely changed (<5% of baseline), skip
    if (d.baselineCount > 0 && Math.abs(d.countDelta) / d.baselineCount < STABLE_COUNT_THRESHOLD) return false;
    // 5. 3-snapshot transient filter: if present in S3 but absent in S2, it's transient
    if (snap2 && d.countDelta > 0) {
      const s2stats = snap2.stats.get(d.ctor);
      if (!s2stats || s2stats.count === 0) return false; // appeared only in S3, transient
    }
    return true;
  });

  // Sort by size growth
  filtered.sort((a, b) => b.sizeDelta - a.sizeDelta);
  const grown = filtered.filter(d => d.sizeDelta > 0);
  const shrunk = filtered.filter(d => d.sizeDelta < 0);

  const totalDelta = snap3.totalSize - snap1.totalSize;

  // Header
  console.log('');
  console.log(`Baseline: ${CYAN}${path.basename(s1Path)}${RESET} (${formatSize(snap1.totalSize)}, ${formatNumber(snap1.nodeCount)} nodes)`);
  if (snap2) {
    console.log(`Warmup:   ${CYAN}${path.basename(s2Path)}${RESET} (${formatSize(snap2.totalSize)}, ${formatNumber(snap2.nodeCount)} nodes)`);
  }
  console.log(`Current:  ${CYAN}${path.basename(s3Path)}${RESET} (${formatSize(snap3.totalSize)}, ${formatNumber(snap3.nodeCount)} nodes)`);

  const arrow = totalDelta > 0
    ? `${RED}+${formatSize(totalDelta)} growth${RESET}`
    : `${GREEN}${formatSize(totalDelta)} freed${RESET}`;
  console.log(`Net change: ${BOLD}${arrow}`);
  console.log(`${DIM}Filters: system types, cache/pool patterns, 1KB floor, ${(STABLE_COUNT_THRESHOLD * 100)}% stable-count${snap2 ? ', 3-snapshot transient' : ''}${RESET}`);

  // Grown table
  if (grown.length > 0) {
    console.log('');
    console.log(`${RED}${BOLD}--- Grown (potential leaks) ---${RESET}`);
    console.log(`${DIM}  #  ${padRight('Constructor', 24)} ${padLeft('+Count', 10)}    ${padLeft('+Size', 10)}    ${padLeft('Current', 10)}${RESET}`);

    grown.slice(0, topN).forEach((d, i) => {
      const countStr = '+' + formatNumber(d.countDelta);
      const sizeStr = '+' + formatSize(d.sizeDelta);
      const curStr = formatSize(d.currentSize);
      console.log(
        `  ${padLeft(String(i + 1), 2)}  ` +
        `${YELLOW}${padRight(d.ctor.substring(0, 24), 24)}${RESET} ` +
        `${RED}${padLeft(countStr, 10)}${RESET}    ` +
        `${RED}${padLeft(sizeStr, 10)}${RESET}    ` +
        `${padLeft(curStr, 10)}`
      );
    });
  } else {
    console.log('');
    console.log(`${GREEN}No significant growth detected.${RESET}`);
  }

  // Shrunk table
  if (shrunk.length > 0) {
    console.log('');
    console.log(`${GREEN}${BOLD}--- Shrunk (freed) ---${RESET}`);
    console.log(`${DIM}  #  ${padRight('Constructor', 24)} ${padLeft('Count', 10)}    ${padLeft('Size', 10)}${RESET}`);

    shrunk.slice(0, 5).forEach((d, i) => {
      console.log(
        `  ${padLeft(String(i + 1), 2)}  ` +
        `${padRight(d.ctor.substring(0, 24), 24)} ` +
        `${GREEN}${padLeft(formatNumber(d.countDelta), 10)}${RESET}    ` +
        `${GREEN}${padLeft(formatSize(d.sizeDelta), 10)}${RESET}`
      );
    });
  }

  // Write JSON summary
  const summary = {
    mode,
    baseline: path.basename(s1Path),
    warmup: s2Path ? path.basename(s2Path) : null,
    current: path.basename(s3Path),
    totalDelta,
    totalDeltaFormatted: formatSize(totalDelta),
    anomalies: grown.slice(0, topN).map(d => ({
      constructor: d.ctor,
      countDelta: d.countDelta,
      sizeDelta: d.sizeDelta,
      sizeDeltaFormatted: formatSize(d.sizeDelta),
      currentCount: d.currentCount,
      currentSize: d.currentSize,
    })),
    timestamp: Date.now(),
  };

  const summaryDir = dir ? path.resolve(dir) : path.dirname(path.resolve(s1Path));
  const summaryPath = path.join(summaryDir, 'diff_summary.json');
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  console.log('');
  console.log(`${DIM}JSON summary: ${summaryPath}${RESET}`);
  console.log('');
}

main();
