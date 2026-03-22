/**
 * demo-leak.cjs — Realistic multi-type memory leak for end-to-end testing
 *
 * Run with: node --inspect=9229 scripts/demo-leak.cjs
 *
 * Simulates a server leaking RequestContext objects that hold Buffers,
 * Maps, closures, and metadata strings. Produces 4-5 distinct growing
 * constructors in heap snapshots — realistic enough to demo to mentors.
 */

'use strict';

class RequestContext {
  constructor(id) {
    this.id = id;
    this.timestamp = Date.now();
    this.payload = Buffer.alloc(1024);  // 1KB request body
    this.metadata = {
      headers: { 'content-type': 'application/json', 'x-request-id': `req-${id}` },
      trace: `trace-${id}-` + 'x'.repeat(128),  // leaked string
    };
    this.responseCache = [{ status: 200, body: 'OK' }];
    this.handler = () => this.id;  // closure capturing `this`
  }
}

const leakedContexts = new Map();
let iteration = 0;
let nextId = 0;

// Simulate CPU-heavy request processing (JSON parse/serialize, hashing, sorting)
function processRequest(ctx) {
  const json = JSON.stringify(ctx.metadata);
  JSON.parse(json);
  // Simulate hash computation
  let hash = 0;
  for (let i = 0; i < json.length; i++) {
    hash = ((hash << 5) - hash + json.charCodeAt(i)) | 0;
  }
  // Simulate sorting a response array
  const arr = Array.from({ length: 100 }, (_, k) => ctx.id * 1000 + k);
  arr.sort((a, b) => b - a);
  ctx.metadata.hash = hash;
  ctx.metadata.sorted = arr.length;
}

const interval = setInterval(() => {
  iteration++;
  for (let i = 0; i < 50; i++) {
    const ctx = new RequestContext(nextId++);
    processRequest(ctx);  // CPU work per request
    leakedContexts.set(ctx.id, ctx);  // Never deleted — the leak
  }

  const heap = process.memoryUsage();
  process.stderr.write(
    `[leak] iteration=${iteration} ` +
    `heap=${(heap.heapUsed / 1024 / 1024).toFixed(1)}MB ` +
    `contexts=${leakedContexts.size}\n`
  );
}, 1000);

// Clean shutdown on SIGINT
process.on('SIGINT', () => {
  clearInterval(interval);
  process.stderr.write(
    `[leak] stopped after ${iteration} iterations, ${leakedContexts.size} contexts\n`
  );
  process.exit(0);
});

// Keep process alive
process.stdin.resume();
process.stderr.write('[leak] started — leaking 50 RequestContexts/sec (Ctrl+C to stop)\n');
