/**
 * analyze-snapshot.cjs — Parse and analyze a V8 .heapsnapshot file
 *
 * Usage: node scripts/analyze-snapshot.cjs --file ./heap.heapsnapshot [--top 10]
 *
 * Parses the V8 heap snapshot format (flat node/edge arrays with metadata),
 * aggregates by constructor name, and outputs LLM-friendly text tables.
 *
 * Note: This POC uses JSON.parse() which loads the entire file into memory.
 * Production version uses a streaming SAX-like parser with 256MB RSS cap
 * and computes retained sizes via Lengauer-Tarjan dominator tree.
 *
 * Zero npm dependencies — uses only node:fs.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

// ANSI colors
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

// --- Argument parsing ---
const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

const file = getArg('file', null);
const topN = parseInt(getArg('top', '10'), 10);

if (!file) {
  console.error('ERROR: --file is required');
  console.error('Usage: node analyze-snapshot.cjs --file ./heap.heapsnapshot [--top 10]');
  process.exit(1);
}

const filePath = path.resolve(file);
if (!fs.existsSync(filePath)) {
  console.error('ERROR: File not found: ' + filePath);
  process.exit(1);
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function padRight(str, len) {
  return str.length >= len ? str : str + ' '.repeat(len - str.length);
}

function padLeft(str, len) {
  return str.length >= len ? str : ' '.repeat(len - str.length) + str;
}

function formatNumber(n) {
  return n.toLocaleString('en-US');
}

function main() {
  // Step 1: Read and parse
  console.log(`Parsing: ${filePath}`);
  let snap;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    snap = JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) {
      console.error('ERROR: Invalid or corrupt heapsnapshot file.');
      console.error('The file may be truncated or not in V8 heapsnapshot format.');
      process.exit(1);
    }
    if (err.code === 'ERR_STRING_TOO_LONG' || err instanceof RangeError) {
      console.error('ERROR: File exceeds prototype parser limit.');
      console.error('Production version uses streaming parser for files > ~200MB.');
      process.exit(1);
    }
    throw err;
  }

  // Step 2: Extract metadata
  const meta = snap.snapshot.meta;
  const nodeFields = meta.node_fields;
  const nodeTypes = meta.node_types;
  const nodes = snap.nodes;
  const edges = snap.edges;
  const strings = snap.strings;

  const stride = nodeFields.length;
  const typeIdx = nodeFields.indexOf('type');
  const nameIdx = nodeFields.indexOf('name');
  const idIdx = nodeFields.indexOf('id');
  const sizeIdx = nodeFields.indexOf('self_size');
  const edgeCountIdx = nodeFields.indexOf('edge_count');

  const nodeCount = nodes.length / stride;
  const edgeStride = meta.edge_fields.length;
  const edgeCount = edges.length / edgeStride;

  // Node type names from the first element of node_types
  const typeNames = Array.isArray(nodeTypes[0]) ? nodeTypes[0] : [];

  // Step 3: Aggregate by constructor
  const ctorStats = new Map(); // constructorName → {count, totalSize}
  let totalSize = 0;

  for (let i = 0; i < nodes.length; i += stride) {
    const typeIndex = nodes[i + typeIdx];
    const nameIndex = nodes[i + nameIdx];
    const selfSize = nodes[i + sizeIdx];

    const typeName = typeNames[typeIndex] || 'unknown';
    // For objects, name is the constructor. For strings/arrays, use type in parens.
    let constructorName;
    if (typeName === 'object' || typeName === 'closure') {
      constructorName = strings[nameIndex] || '(anonymous)';
    } else {
      constructorName = '(' + typeName + ')';
    }

    totalSize += selfSize;

    if (!ctorStats.has(constructorName)) {
      ctorStats.set(constructorName, { count: 0, totalSize: 0 });
    }
    const stats = ctorStats.get(constructorName);
    stats.count++;
    stats.totalSize += selfSize;
  }

  // Step 4: Sort and format output
  const byCount = [...ctorStats.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, topN);

  const bySize = [...ctorStats.entries()]
    .sort((a, b) => b[1].totalSize - a[1].totalSize)
    .slice(0, topN);

  // Header
  console.log('');
  console.log(`${BOLD}=== Heap Snapshot Analysis ===${RESET}`);
  console.log(`File: ${CYAN}${path.basename(filePath)}${RESET}`);
  console.log(`Total nodes: ${BOLD}${formatNumber(nodeCount)}${RESET}`);
  console.log(`Total edges: ${BOLD}${formatNumber(edgeCount)}${RESET}`);
  console.log(`Unique constructors: ${BOLD}${formatNumber(ctorStats.size)}${RESET}`);
  console.log(`Total heap size: ${BOLD}${formatSize(totalSize)}${RESET}`);

  // Table: Top by instance count
  console.log('');
  console.log(`${BOLD}--- Top ${topN} by Instance Count ---${RESET}`);
  console.log(`${DIM}  #  ${padRight('Constructor', 24)} ${padLeft('Count', 10)}    ${padLeft('Size', 10)}${RESET}`);
  byCount.forEach(([name, stats], i) => {
    console.log(
      `  ${padLeft(String(i + 1), 2)}  ` +
      `${YELLOW}${padRight(name.substring(0, 24), 24)}${RESET} ` +
      `${padLeft(formatNumber(stats.count), 10)}    ` +
      `${CYAN}${padLeft(formatSize(stats.totalSize), 10)}${RESET}`
    );
  });

  // Table: Top by total size
  console.log('');
  console.log(`${BOLD}--- Top ${topN} by Total Size ---${RESET}`);
  console.log(`${DIM}  #  ${padRight('Constructor', 24)} ${padLeft('Count', 10)}    ${padLeft('Size', 10)}${RESET}`);
  bySize.forEach(([name, stats], i) => {
    console.log(
      `  ${padLeft(String(i + 1), 2)}  ` +
      `${YELLOW}${padRight(name.substring(0, 24), 24)}${RESET} ` +
      `${padLeft(formatNumber(stats.count), 10)}    ` +
      `${CYAN}${padLeft(formatSize(stats.totalSize), 10)}${RESET}`
    );
  });

  console.log('');
}

main();
