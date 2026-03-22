/**
 * retainer-analysis.cjs — Find retainer chains for leaked constructors
 *
 * Usage:
 *   node retainer-analysis.cjs --file snapshot.heapsnapshot --constructor RequestContext [--depth 6]
 *   node retainer-analysis.cjs --file snapshot.heapsnapshot --diff diff_summary.json [--depth 6]
 *
 * Walks containment edges BACKWARD from leaked objects to GC roots using BFS,
 * showing WHY objects can't be garbage collected.
 *
 * When --diff is provided, automatically analyzes retainer chains for all
 * anomalies in the diff summary (output from compare-snapshots.cjs).
 *
 * Zero npm dependencies.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

// ANSI colors
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const MAGENTA = '\x1b[35m';
const RESET = '\x1b[0m';

const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

const file = getArg('file', null);
const targetCtor = getArg('constructor', null);
const diffFile = getArg('diff', null);
const maxDepth = parseInt(getArg('depth', '6'), 10);
const maxChains = parseInt(getArg('chains', '3'), 10);
const maxSamples = parseInt(getArg('samples', '5'), 10); // max nodes to sample per constructor

if (!file) {
  console.error('ERROR: --file is required');
  console.error('Usage: node retainer-analysis.cjs --file snap.heapsnapshot --constructor RequestContext');
  console.error('   or: node retainer-analysis.cjs --file snap.heapsnapshot --diff diff_summary.json');
  process.exit(1);
}

if (!targetCtor && !diffFile) {
  console.error('ERROR: --constructor or --diff is required');
  process.exit(1);
}

function formatSize(bytes) {
  const abs = Math.abs(bytes);
  if (abs >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (abs >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function main() {
  const filePath = path.resolve(file);
  console.log(`${BOLD}=== Retainer Chain Analysis ===${RESET}`);
  console.log(`${DIM}Parsing: ${path.basename(filePath)}${RESET}`);

  const raw = fs.readFileSync(filePath, 'utf8');
  const snap = JSON.parse(raw);

  const meta = snap.snapshot.meta;
  const nodeFields = meta.node_fields;
  const edgeFields = meta.edge_fields;
  const nodeTypes = Array.isArray(meta.node_types[0]) ? meta.node_types[0] : [];
  const edgeTypes = Array.isArray(meta.edge_types[0]) ? meta.edge_types[0] : [];
  const nodes = snap.nodes;
  const edges = snap.edges;
  const strings = snap.strings;

  const nodeStride = nodeFields.length;
  const edgeStride = edgeFields.length;

  // Node field indices
  const nTypeIdx = nodeFields.indexOf('type');
  const nNameIdx = nodeFields.indexOf('name');
  const nIdIdx = nodeFields.indexOf('id');
  const nSizeIdx = nodeFields.indexOf('self_size');
  const nEdgeCountIdx = nodeFields.indexOf('edge_count');

  // Edge field indices
  const eTypeIdx = edgeFields.indexOf('type');
  const eNameIdx = edgeFields.indexOf('name_or_index');
  const eToNodeIdx = edgeFields.indexOf('to_node');

  const nodeCount = nodes.length / nodeStride;

  // Build node info array and forward edge map
  console.log(`${DIM}Building graph (${nodeCount.toLocaleString()} nodes)...${RESET}`);

  // For each node, compute its constructor name
  function getCtorName(nodeOffset) {
    const typeIndex = nodes[nodeOffset + nTypeIdx];
    const nameIndex = nodes[nodeOffset + nNameIdx];
    const typeName = nodeTypes[typeIndex] || 'unknown';
    if (typeName === 'object' || typeName === 'closure') {
      return strings[nameIndex] || '(anonymous)';
    }
    return '(' + typeName + ')';
  }

  function getNodeId(nodeOffset) {
    return nodes[nodeOffset + nIdIdx];
  }

  function getNodeSize(nodeOffset) {
    return nodes[nodeOffset + nSizeIdx];
  }

  // Build reverse edge map: toNodeOffset → [{fromNodeOffset, edgeType, edgeName}]
  // This tells us "who points TO this node?"
  const retainers = new Map(); // nodeOffset → [{from, type, name}]

  let edgeOffset = 0;
  for (let nodeIdx = 0; nodeIdx < nodeCount; nodeIdx++) {
    const nodeOffset = nodeIdx * nodeStride;
    const edgeCount = nodes[nodeOffset + nEdgeCountIdx];

    for (let e = 0; e < edgeCount; e++) {
      const eOff = (edgeOffset + e) * edgeStride;
      const eType = edgeTypes[edges[eOff + eTypeIdx]] || 'unknown';
      const eNameOrIdx = edges[eOff + eNameIdx];
      const toNodeOffset = edges[eOff + eToNodeIdx]; // byte offset into nodes array

      // Skip weak references — they don't prevent GC
      if (eType === 'weak') continue;

      const edgeName = (eType === 'element')
        ? `[${eNameOrIdx}]`
        : (strings[eNameOrIdx] || String(eNameOrIdx));

      if (!retainers.has(toNodeOffset)) {
        retainers.set(toNodeOffset, []);
      }
      retainers.get(toNodeOffset).push({
        from: nodeOffset,
        type: eType,
        name: edgeName,
      });
    }
    edgeOffset += edgeCount;
  }

  console.log(`${DIM}Reverse edge map built (${retainers.size.toLocaleString()} targets)${RESET}`);

  // GC roots are the first node (synthetic root) children
  const rootNodeOffset = 0; // Node 0 is always the synthetic root

  // BFS backward from a node to find retainer chains
  function findRetainerChains(startOffset) {
    const chains = [];
    // BFS: each entry is {nodeOffset, chain: [{nodeOffset, edgeType, edgeName}]}
    const queue = [{ nodeOffset: startOffset, chain: [] }];
    const visited = new Set([startOffset]);

    while (queue.length > 0 && chains.length < maxChains) {
      const { nodeOffset, chain } = queue.shift();

      // Reached root?
      if (nodeOffset === rootNodeOffset) {
        chains.push(chain);
        continue;
      }

      // Too deep?
      if (chain.length >= maxDepth) {
        chains.push([...chain, { nodeOffset: -1, edgeType: '...', edgeName: `(truncated at depth ${maxDepth})` }]);
        continue;
      }

      const rets = retainers.get(nodeOffset);
      if (!rets || rets.length === 0) {
        // Unreachable from root (shouldn't happen for live objects)
        chains.push([...chain, { nodeOffset: -1, edgeType: '?', edgeName: '(no retainers)' }]);
        continue;
      }

      // Follow up to 3 retainers to avoid explosion
      const toExplore = rets.slice(0, 3);
      for (const ret of toExplore) {
        if (visited.has(ret.from)) continue;
        visited.add(ret.from);
        queue.push({
          nodeOffset: ret.from,
          chain: [...chain, {
            nodeOffset: ret.from,
            edgeType: ret.type,
            edgeName: ret.name,
          }],
        });
      }
    }

    return chains;
  }

  // Format a retainer chain for display
  function formatChain(targetOffset, chain) {
    const targetName = getCtorName(targetOffset);
    const targetId = getNodeId(targetOffset);
    const targetSize = getNodeSize(targetOffset);

    let output = `  ${YELLOW}${targetName}${RESET} @${targetId} (${formatSize(targetSize)})\n`;

    if (chain.length === 0) {
      output += `    ${DIM}└─ (GC root — directly retained)${RESET}\n`;
      return output;
    }

    // Chain goes from target → root, display root → target
    const reversed = [...chain].reverse();
    for (let i = 0; i < reversed.length; i++) {
      const step = reversed[i];
      const isLast = i === reversed.length - 1;
      const prefix = isLast ? '└─' : '├─';
      const indent = '    ';

      if (step.nodeOffset === -1) {
        output += `${indent}${DIM}${prefix} ${step.edgeName}${RESET}\n`;
      } else {
        const ctor = getCtorName(step.nodeOffset);
        const id = getNodeId(step.nodeOffset);
        const edgeColor = step.edgeType === 'property' ? CYAN
          : step.edgeType === 'element' ? MAGENTA
          : step.edgeType === 'internal' ? DIM
          : '';
        output += `${indent}${prefix} ${edgeColor}${step.edgeType}${RESET}: ${GREEN}${step.edgeName}${RESET} → ${BOLD}${ctor}${RESET} @${id}\n`;
      }
    }
    return output;
  }

  // Determine which constructors to analyze
  let targets = [];
  if (diffFile) {
    const diffPath = path.resolve(diffFile);
    const summary = JSON.parse(fs.readFileSync(diffPath, 'utf8'));
    targets = (summary.anomalies || []).map(a => a.constructor);
    console.log(`${DIM}Analyzing ${targets.length} anomalies from diff summary${RESET}`);
  } else {
    targets = [targetCtor];
  }

  // JSON output for LLM consumption
  const results = [];

  for (const ctor of targets) {
    console.log('');
    console.log(`${BOLD}${RED}▶ ${ctor}${RESET}`);

    // Find nodes matching this constructor
    const matchingNodes = [];
    for (let i = 0; i < nodeCount && matchingNodes.length < maxSamples; i++) {
      const offset = i * nodeStride;
      if (getCtorName(offset) === ctor) {
        matchingNodes.push(offset);
      }
    }

    if (matchingNodes.length === 0) {
      console.log(`  ${DIM}No instances found in snapshot${RESET}`);
      results.push({ constructor: ctor, chains: [], note: 'No instances found' });
      continue;
    }

    console.log(`  ${DIM}Sampling ${matchingNodes.length} instance(s), finding retainer chains (max depth ${maxDepth})${RESET}`);

    const ctorChains = [];
    for (const nodeOffset of matchingNodes) {
      const chains = findRetainerChains(nodeOffset);
      for (const chain of chains) {
        console.log(formatChain(nodeOffset, chain));
        ctorChains.push({
          nodeId: getNodeId(nodeOffset),
          selfSize: getNodeSize(nodeOffset),
          path: chain.map(step => ({
            constructor: step.nodeOffset >= 0 ? getCtorName(step.nodeOffset) : null,
            nodeId: step.nodeOffset >= 0 ? getNodeId(step.nodeOffset) : null,
            edgeType: step.edgeType,
            edgeName: step.edgeName,
          })),
        });
      }
    }

    results.push({ constructor: ctor, chains: ctorChains });
  }

  // Write JSON output
  const outDir = diffFile ? path.dirname(path.resolve(diffFile)) : path.dirname(path.resolve(file));
  const outPath = path.join(outDir, 'retainer_chains.json');
  fs.writeFileSync(outPath, JSON.stringify({ results, snapshotFile: path.basename(filePath) }, null, 2));
  console.log('');
  console.log(`${GREEN}Retainer chains saved:${RESET} ${BOLD}${outPath}${RESET}`);
  console.log(`${DIM}Feed this to the LLM with prompt_template.txt for root cause analysis${RESET}`);
}

main();
