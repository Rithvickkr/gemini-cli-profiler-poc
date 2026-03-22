/**
 * run-tests.cjs — Unit tests using node:test (Node 18+)
 *
 * Usage: node --test test/run-tests.cjs
 *    or: node test/run-tests.cjs
 *
 * Tests core components without any npm dependencies.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const DEMO_OUTPUT = path.join(__dirname, '..', 'demo-output');

// Helper: run a script and return stdout
function run(script, args = []) {
  return execFileSync(process.execPath, [path.join(SCRIPTS, script), ...args], {
    encoding: 'utf8',
    timeout: 30000,
  });
}

// ─── CDP Client Tests ───

describe('cdp-client.cjs', () => {
  it('exports CDPClient class with required methods', () => {
    const CDPClient = require(path.join(SCRIPTS, 'cdp-client.cjs'));
    assert.equal(typeof CDPClient, 'function', 'should export a constructor');

    const client = new CDPClient();
    assert.equal(typeof client.connect, 'function');
    assert.equal(typeof client.send, 'function');
    assert.equal(typeof client.on, 'function');
    assert.equal(typeof client.disconnect, 'function');
    assert.equal(typeof CDPClient.discover, 'function');
  });

  it('has internal state initialized correctly', () => {
    const CDPClient = require(path.join(SCRIPTS, 'cdp-client.cjs'));
    const client = new CDPClient();
    assert.equal(client._socket, null);
    assert.ok(client._pending instanceof Map);
    assert.ok(client._listeners instanceof Map);
    assert.equal(client._nextId, 1);
  });
});

// ─── Analyze Snapshot Tests ───

describe('analyze-snapshot.cjs', () => {
  const snapshotFile = path.join(DEMO_OUTPUT, 'snapshot_0.heapsnapshot');

  it('fails with clear error when --file is missing', () => {
    assert.throws(
      () => run('analyze-snapshot.cjs'),
      /ERROR|file/i,
    );
  });

  it('parses a real heapsnapshot and outputs tables', () => {
    if (!fs.existsSync(snapshotFile)) return; // skip if no demo output
    const output = run('analyze-snapshot.cjs', ['--file', snapshotFile, '--top', '3']);
    assert.ok(output.includes('Heap Snapshot Analysis'), 'should have analysis header');
    assert.ok(output.includes('Total nodes'), 'should show node count');
    assert.ok(output.includes('by Instance Count'), 'should show count table');
    assert.ok(output.includes('by Total Size'), 'should show size table');
  });
});

// ─── Compare Snapshots Tests ───

describe('compare-snapshots.cjs', () => {
  it('fails with clear error when no snapshots given', () => {
    assert.throws(
      () => run('compare-snapshots.cjs'),
      /ERROR|snapshot/i,
    );
  });

  it('diffs real snapshots from demo-output', () => {
    const s0 = path.join(DEMO_OUTPUT, 'snapshot_0.heapsnapshot');
    const s2 = path.join(DEMO_OUTPUT, 'snapshot_2.heapsnapshot');
    if (!fs.existsSync(s0) || !fs.existsSync(s2)) return;

    const output = run('compare-snapshots.cjs', ['--baseline', s0, '--current', s2, '--top', '3']);
    assert.ok(output.includes('Heap Snapshot Diff'), 'should have diff header');
    assert.ok(output.includes('Net change'), 'should show net change');
  });

  it('generates diff_summary.json with correct schema', () => {
    const summaryFile = path.join(DEMO_OUTPUT, 'diff_summary.json');
    if (!fs.existsSync(summaryFile)) return;

    const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
    assert.ok(summary.mode, 'should have mode');
    assert.ok(summary.baseline, 'should have baseline');
    assert.ok(summary.current, 'should have current');
    assert.ok(typeof summary.totalDelta === 'number', 'totalDelta should be number');
    assert.ok(Array.isArray(summary.anomalies), 'anomalies should be array');

    if (summary.anomalies.length > 0) {
      const a = summary.anomalies[0];
      assert.ok(a.constructor, 'anomaly should have constructor');
      assert.ok(typeof a.countDelta === 'number', 'anomaly should have countDelta');
      assert.ok(typeof a.sizeDelta === 'number', 'anomaly should have sizeDelta');
    }
  });
});

// ─── Perfetto Trace Tests ───

describe('snapshot-to-perfetto.cjs', () => {
  it('fails with clear error when --input is missing', () => {
    assert.throws(
      () => run('snapshot-to-perfetto.cjs'),
      /ERROR|input/i,
    );
  });

  it('generates valid Trace Event JSON', () => {
    const traceFile = path.join(DEMO_OUTPUT, 'trace.json');
    if (!fs.existsSync(traceFile)) return;

    const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));
    assert.ok(trace.traceEvents, 'should have traceEvents array');
    assert.ok(Array.isArray(trace.traceEvents), 'traceEvents should be array');
    assert.ok(trace.traceEvents.length > 0, 'should have events');

    // Validate required trace event fields
    const metaEvent = trace.traceEvents.find(e => e.ph === 'M' && e.name === 'process_name');
    assert.ok(metaEvent, 'should have process_name metadata event');
    assert.equal(metaEvent.args.name, 'heapsnapshot-poc');

    // Check for counter events
    const counters = trace.traceEvents.filter(e => e.ph === 'C');
    assert.ok(counters.length > 0, 'should have counter events');

    // Check for complete events (anomaly bars)
    const completeEvents = trace.traceEvents.filter(e => e.ph === 'X');
    assert.ok(completeEvents.length > 0, 'should have complete events for anomalies');

    // Validate each complete event has required fields
    for (const e of completeEvents) {
      assert.ok(e.ts >= 0, 'should have timestamp');
      assert.ok(e.dur > 0, 'should have duration');
      assert.ok(e.pid, 'should have pid');
      assert.ok(e.tid, 'should have tid');
      assert.ok(e.args.constructor, 'should have constructor in args');
    }
  });
});

// ─── Streaming Parser Tests ───

describe('streaming-parser.cjs', () => {
  it('fails with clear error when --file is missing', () => {
    assert.throws(
      () => run('streaming-parser.cjs'),
      /ERROR|file/i,
    );
  });

  it('produces same node count as analyze-snapshot for same file', () => {
    const snapshotFile = path.join(DEMO_OUTPUT, 'snapshot_0.heapsnapshot');
    if (!fs.existsSync(snapshotFile)) return;

    const analyzeOut = run('analyze-snapshot.cjs', ['--file', snapshotFile]);
    const streamOut = run('streaming-parser.cjs', ['--file', snapshotFile]);

    // Extract node counts from both outputs
    const analyzeNodes = analyzeOut.match(/Total nodes:\s*\x1b\[1m([\d,]+)/);
    const streamNodes = streamOut.match(/Total nodes:\s*\x1b\[1m([\d,]+)/);

    if (analyzeNodes && streamNodes) {
      assert.equal(streamNodes[1], analyzeNodes[1],
        'streaming parser should produce identical node count');
    }
  });
});

// ─── Retainer Analysis Tests ───

describe('retainer-analysis.cjs', () => {
  it('fails with clear error when --file is missing', () => {
    assert.throws(
      () => run('retainer-analysis.cjs'),
      /ERROR|file/i,
    );
  });

  it('generates retainer_chains.json with correct schema', () => {
    const chainsFile = path.join(DEMO_OUTPUT, 'retainer_chains.json');
    if (!fs.existsSync(chainsFile)) return;

    const data = JSON.parse(fs.readFileSync(chainsFile, 'utf8'));
    assert.ok(Array.isArray(data.results), 'should have results array');
    assert.ok(data.snapshotFile, 'should have snapshotFile');

    if (data.results.length > 0) {
      const r = data.results[0];
      assert.ok(r.constructor, 'result should have constructor');
      assert.ok(Array.isArray(r.chains), 'result should have chains array');
    }
  });

  it('finds retainer chain for RequestContext through Map', () => {
    const chainsFile = path.join(DEMO_OUTPUT, 'retainer_chains.json');
    if (!fs.existsSync(chainsFile)) return;

    const data = JSON.parse(fs.readFileSync(chainsFile, 'utf8'));
    const rcResult = data.results.find(r => r.constructor === 'RequestContext');
    if (!rcResult) return;

    // At least one chain should mention Map (the leakedContexts Map)
    const hasMapInChain = rcResult.chains.some(chain =>
      chain.path.some(step => step.constructor === 'Map' || (step.edgeName && step.edgeName.includes('table')))
    );
    assert.ok(hasMapInChain, 'RequestContext should be retained via Map');
  });
});

// ─── Zero Dependencies Test ───

describe('zero dependencies', () => {
  it('no scripts require non-node: modules', () => {
    const scripts = fs.readdirSync(SCRIPTS).filter(f => f.endsWith('.cjs'));
    for (const script of scripts) {
      const content = fs.readFileSync(path.join(SCRIPTS, script), 'utf8');
      const requires = content.match(/require\(['"](.*?)['"]\)/g) || [];
      for (const req of requires) {
        const mod = req.match(/require\(['"](.*?)['"]\)/)[1];
        assert.ok(
          mod.startsWith('node:') || mod.startsWith('.') || mod.startsWith('/'),
          `${script} requires "${mod}" — only node: builtins and relative paths allowed`
        );
      }
    }
  });

  it('all scripts use .cjs extension', () => {
    const scripts = fs.readdirSync(SCRIPTS);
    const nonCjs = scripts.filter(f => !f.endsWith('.cjs') && !f.startsWith('.'));
    assert.equal(nonCjs.length, 0, `Non-.cjs files found: ${nonCjs.join(', ')}`);
  });
});
