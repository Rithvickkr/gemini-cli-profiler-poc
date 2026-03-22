/**
 * streaming-parser.cjs — SAX-like streaming heapsnapshot parser
 *
 * Usage: node streaming-parser.cjs --file snapshot.heapsnapshot [--top 10] [--max-rss 256]
 *
 * Parses V8 .heapsnapshot files incrementally without loading the entire JSON
 * into memory. Designed for large (500MB–2GB) snapshots where JSON.parse() OOMs.
 *
 * Architecture:
 *   1. First pass (small read): extract snapshot.meta header for field layout
 *   2. Second pass (streaming): read nodes array as a stream, process in chunks
 *      of `stride` integers, aggregate by constructor in-place
 *   3. RSS monitoring: aborts if memory exceeds --max-rss (default 256MB)
 *
 * The key insight: V8 heapsnapshot nodes are a flat array of integers.
 * Each node is `stride` consecutive integers (typically 7: type, name,
 * id, self_size, edge_count, trace_node_id, detachedness).
 * We don't need the full JSON tree — just the nodes array + strings array.
 *
 * Zero npm dependencies.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

// ANSI colors
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const RESET = '\x1b[0m';

const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

const file = getArg('file', null);
const topN = parseInt(getArg('top', '10'), 10);
const maxRssMB = parseInt(getArg('max-rss', '256'), 10);

if (!file) {
  console.error('ERROR: --file is required');
  console.error('Usage: node streaming-parser.cjs --file snapshot.heapsnapshot [--top 10] [--max-rss 256]');
  process.exit(1);
}

const filePath = path.resolve(file);
if (!fs.existsSync(filePath)) {
  console.error(`ERROR: File not found: ${filePath}`);
  process.exit(1);
}

function formatSize(bytes) {
  const abs = Math.abs(bytes);
  if (abs >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (abs >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (abs >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function padRight(s, n) { return s.length >= n ? s : s + ' '.repeat(n - s.length); }
function padLeft(s, n) { return s.length >= n ? s : ' '.repeat(n - s.length) + s; }
function formatNumber(n) { return n.toLocaleString('en-US'); }

function checkRss(label) {
  const rss = process.memoryUsage.rss();
  const rssMB = rss / 1024 / 1024;
  if (rssMB > maxRssMB) {
    console.error(`${RED}ABORT: RSS ${rssMB.toFixed(0)}MB exceeds limit ${maxRssMB}MB at ${label}${RESET}`);
    process.exit(1);
  }
  return rssMB;
}

/**
 * Streaming tokenizer for JSON number arrays.
 * Reads a file stream and yields integers from a specific top-level array.
 *
 * Strategy: scan character-by-character looking for the "nodes":[ or "strings":[
 * section, then extract values incrementally.
 */
class StreamingSnapshotParser {
  constructor(filePath) {
    this.filePath = filePath;
    this.fileSize = fs.statSync(filePath).size;
  }

  /**
   * Extract the snapshot metadata (node_fields, edge_fields, node_types, edge_types)
   * by reading only the first portion of the file (meta is always near the top).
   */
  extractMeta() {
    // Read first 64KB — meta header is always within this range
    const fd = fs.openSync(this.filePath, 'r');
    const headerBuf = Buffer.alloc(Math.min(65536, this.fileSize));
    fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    fs.closeSync(fd);

    const headerStr = headerBuf.toString('utf8');

    // Find "snapshot":{"meta":{ ... }} — extract the meta object
    const metaStart = headerStr.indexOf('"meta"');
    if (metaStart === -1) throw new Error('Cannot find "meta" in heapsnapshot header');

    // Find the opening brace of meta value
    const braceStart = headerStr.indexOf('{', metaStart + 6);
    // Count braces to find matching close
    let depth = 0;
    let metaEnd = braceStart;
    for (let i = braceStart; i < headerStr.length; i++) {
      if (headerStr[i] === '{') depth++;
      else if (headerStr[i] === '}') { depth--; if (depth === 0) { metaEnd = i + 1; break; } }
    }

    const metaJson = headerStr.substring(braceStart, metaEnd);
    return JSON.parse(metaJson);
  }

  /**
   * Stream through the file and extract the strings array.
   * Strings are needed to resolve constructor names from name indices.
   *
   * For very large files, strings typically take ~10-30% of file size.
   * We read from the end of file where strings array usually lives.
   */
  extractStrings() {
    // Read file in chunks from the end to find "strings":["...",...]
    const chunkSize = 1024 * 1024 * 32; // 32MB chunks
    const fd = fs.openSync(this.filePath, 'r');

    // Strategy: find "strings":[ then read until ] — strings are typically at the end
    // For streaming, we'll do a targeted read
    let stringsStart = -1;
    const scanBuf = Buffer.alloc(Math.min(chunkSize, this.fileSize));

    // Scan forward to find "strings" key position
    let pos = 0;
    while (pos < this.fileSize) {
      const bytesToRead = Math.min(scanBuf.length, this.fileSize - pos);
      fs.readSync(fd, scanBuf, 0, bytesToRead, pos);
      const chunk = scanBuf.toString('utf8', 0, bytesToRead);
      const idx = chunk.indexOf('"strings"');
      if (idx !== -1) {
        stringsStart = pos + idx;
        break;
      }
      // Overlap by 20 bytes to handle boundary splits
      pos += bytesToRead - 20;
      checkRss('scanning for strings');
    }

    if (stringsStart === -1) {
      fs.closeSync(fd);
      throw new Error('Cannot find "strings" array in heapsnapshot');
    }

    // Read from stringsStart to end of file
    const stringsLen = this.fileSize - stringsStart;
    const stringsBuf = Buffer.alloc(stringsLen);
    fs.readSync(fd, stringsBuf, 0, stringsLen, stringsStart);
    fs.closeSync(fd);

    checkRss('after reading strings section');

    let strContent = stringsBuf.toString('utf8');
    // Extract array: find [ after "strings":
    const arrStart = strContent.indexOf('[');
    // Find the final ] — it's the last ] before the file-closing }
    const arrEnd = strContent.lastIndexOf(']');
    strContent = strContent.substring(arrStart + 1, arrEnd);

    // Parse strings incrementally — they're comma-separated quoted strings
    const strings = [];
    let i = 0;
    while (i < strContent.length) {
      // Skip whitespace and commas
      while (i < strContent.length && (strContent[i] === ',' || strContent[i] === ' ' || strContent[i] === '\n' || strContent[i] === '\r')) i++;
      if (i >= strContent.length) break;

      if (strContent[i] === '"') {
        // Find end of string (handle escapes)
        let end = i + 1;
        while (end < strContent.length) {
          if (strContent[end] === '\\') { end += 2; continue; }
          if (strContent[end] === '"') break;
          end++;
        }
        try {
          strings.push(JSON.parse(strContent.substring(i, end + 1)));
        } catch {
          strings.push(strContent.substring(i + 1, end));
        }
        i = end + 1;
      } else {
        i++;
      }

      // RSS check every 100K strings
      if (strings.length % 100000 === 0) checkRss(`parsing strings (${strings.length})`);
    }

    return strings;
  }

  /**
   * Stream through the nodes array and aggregate by constructor.
   * This is the core streaming logic — reads integers from the flat array
   * without holding the entire array in memory.
   */
  streamNodes(meta, strings) {
    const nodeFields = meta.node_fields;
    const nodeTypes = Array.isArray(meta.node_types[0]) ? meta.node_types[0] : [];
    const stride = nodeFields.length;
    const typeIdx = nodeFields.indexOf('type');
    const nameIdx = nodeFields.indexOf('name');
    const sizeIdx = nodeFields.indexOf('self_size');

    const fd = fs.openSync(this.filePath, 'r');

    // Find "nodes":[ position
    const scanBuf = Buffer.alloc(Math.min(1024 * 1024, this.fileSize));
    let nodesStart = -1;
    let pos = 0;
    while (pos < this.fileSize) {
      const bytesToRead = Math.min(scanBuf.length, this.fileSize - pos);
      fs.readSync(fd, scanBuf, 0, bytesToRead, pos);
      const chunk = scanBuf.toString('utf8', 0, bytesToRead);
      const idx = chunk.indexOf('"nodes"');
      if (idx !== -1) {
        const arrStart = chunk.indexOf('[', idx);
        nodesStart = pos + arrStart + 1; // position after [
        break;
      }
      pos += bytesToRead - 20;
    }

    if (nodesStart === -1) {
      fs.closeSync(fd);
      throw new Error('Cannot find "nodes" array');
    }

    // Stream through nodes array, reading integers
    const ctorStats = new Map();
    let totalSize = 0;
    let nodeCount = 0;
    let numBuf = '';
    let fieldIndex = 0; // which field within current node (0..stride-1)
    let currentNode = new Array(stride);
    const readBuf = Buffer.alloc(1024 * 256); // 256KB read buffer

    let filePos = nodesStart;
    let done = false;

    while (!done && filePos < this.fileSize) {
      const bytesToRead = Math.min(readBuf.length, this.fileSize - filePos);
      fs.readSync(fd, readBuf, 0, bytesToRead, filePos);
      const chunk = readBuf.toString('utf8', 0, bytesToRead);

      for (let ci = 0; ci < chunk.length; ci++) {
        const ch = chunk[ci];

        if (ch === ']') {
          // End of nodes array — flush last number if any
          if (numBuf.length > 0) {
            currentNode[fieldIndex] = parseInt(numBuf, 10);
            fieldIndex++;
            numBuf = '';
          }
          // Process final node if complete
          if (fieldIndex === stride) {
            const typeIndex = currentNode[typeIdx];
            const nameIndex = currentNode[nameIdx];
            const selfSize = currentNode[sizeIdx];
            const typeName = nodeTypes[typeIndex] || 'unknown';
            const ctor = (typeName === 'object' || typeName === 'closure')
              ? (strings[nameIndex] || '(anonymous)')
              : '(' + typeName + ')';
            totalSize += selfSize;
            if (!ctorStats.has(ctor)) ctorStats.set(ctor, { count: 0, totalSize: 0 });
            const s = ctorStats.get(ctor);
            s.count++;
            s.totalSize += selfSize;
            nodeCount++;
          }
          done = true;
          break;
        }

        if (ch >= '0' && ch <= '9') {
          numBuf += ch;
        } else if (ch === ',' || ch === '\n' || ch === '\r' || ch === ' ') {
          if (numBuf.length > 0) {
            currentNode[fieldIndex] = parseInt(numBuf, 10);
            numBuf = '';
            fieldIndex++;

            if (fieldIndex === stride) {
              // Complete node — aggregate
              const typeIndex = currentNode[typeIdx];
              const nameIndex = currentNode[nameIdx];
              const selfSize = currentNode[sizeIdx];
              const typeName = nodeTypes[typeIndex] || 'unknown';
              const ctor = (typeName === 'object' || typeName === 'closure')
                ? (strings[nameIndex] || '(anonymous)')
                : '(' + typeName + ')';
              totalSize += selfSize;
              if (!ctorStats.has(ctor)) ctorStats.set(ctor, { count: 0, totalSize: 0 });
              const s = ctorStats.get(ctor);
              s.count++;
              s.totalSize += selfSize;
              nodeCount++;
              fieldIndex = 0;

              // RSS check every 50K nodes
              if (nodeCount % 50000 === 0) {
                checkRss(`streaming nodes (${nodeCount.toLocaleString()})`);
              }
            }
          }
        }
      }

      filePos += bytesToRead;
    }

    fs.closeSync(fd);
    return { ctorStats, totalSize, nodeCount };
  }
}

function main() {
  const stat = fs.statSync(filePath);
  console.log(`${BOLD}=== Streaming Heap Snapshot Analysis ===${RESET}`);
  console.log(`File: ${CYAN}${path.basename(filePath)}${RESET} (${formatSize(stat.size)})`);
  console.log(`RSS limit: ${maxRssMB}MB`);
  console.log('');

  const parser = new StreamingSnapshotParser(filePath);

  // Step 1: Extract metadata
  const startRss = checkRss('start');
  console.log(`${DIM}[1/3] Extracting metadata...${RESET}`);
  const meta = parser.extractMeta();
  console.log(`  Fields: ${meta.node_fields.join(', ')} (stride=${meta.node_fields.length})`);

  // Step 2: Extract strings
  console.log(`${DIM}[2/3] Extracting strings...${RESET}`);
  const strings = parser.extractStrings();
  console.log(`  Strings: ${formatNumber(strings.length)}`);
  const stringsRss = checkRss('after strings');

  // Step 3: Stream nodes
  console.log(`${DIM}[3/3] Streaming nodes...${RESET}`);
  const { ctorStats, totalSize, nodeCount } = parser.streamNodes(meta, strings);
  const endRss = checkRss('done');

  // Output results
  console.log('');
  console.log(`${BOLD}=== Results ===${RESET}`);
  console.log(`Total nodes: ${BOLD}${formatNumber(nodeCount)}${RESET}`);
  console.log(`Unique constructors: ${BOLD}${formatNumber(ctorStats.size)}${RESET}`);
  console.log(`Total heap size: ${BOLD}${formatSize(totalSize)}${RESET}`);
  console.log(`Peak RSS: ${BOLD}${endRss.toFixed(0)}MB${RESET} / ${maxRssMB}MB limit`);

  // Tables
  const byCount = [...ctorStats.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, topN);

  const bySize = [...ctorStats.entries()]
    .sort((a, b) => b[1].totalSize - a[1].totalSize)
    .slice(0, topN);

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
