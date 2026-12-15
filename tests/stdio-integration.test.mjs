import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN_PATH = join(ROOT_DIR, 'bin/google-shopping-feed-mcp.mjs');

function openStdioSession() {
  const child = spawn(process.execPath, [BIN_PATH], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  let nextId = 1;
  const pending = new Map();
  let stderr = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  function request(method, params = {}) {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new Error(`Timeout waiting for ${method}; stderr=${stderr}`));
      }, 10_000);
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      child.stdin.write(payload);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function close() {
    child.stdin.end();
    await new Promise((r) => child.once('close', r));
  }

  return { request, notify, close };
}

test('CLI: --version and --help exit 0 and include canonical gmv.dev and shopping-feed-qa URLs', () => {
  const ver = spawnSync(process.execPath, [BIN_PATH, '--version'], { encoding: 'utf8' });
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^gmv-google-shopping-feed-mcp v\d+\.\d+\.\d+$/);

  const help = spawnSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('https://gmv.dev/tools/gmv-google-shopping-feed-mcp'));
  assert.ok(help.stdout.includes('https://gmv.dev/free-tools/shopping-feed-qa'));
  assert.ok(help.stdout.includes('audit_merchant_feed_file'));
  assert.ok(help.stdout.includes('verify_gtin_barcodes'));
  assert.ok(help.stdout.includes('optimize_shopping_title'));
  assert.ok(help.stdout.includes('diagnose_gmc_disapprovals'));
  assert.ok(help.stdout.includes('audit_variant_attribute_matrix'));
  assert.ok(help.stdout.includes('calculate_shopping_bid_roas'));

  const badArg = spawnSync(process.execPath, [BIN_PATH, '--unknown-flag'], { encoding: 'utf8' });
  assert.equal(badArg.status, 2);
});

test('MCP stdio round-trip: initialize, 6 tools with strict readOnly annotations, dual outputs & clean isError', async () => {
  const session = openStdioSession();
  try {
    const init = await session.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'stdio-test-client', version: '1.0.0' },
    });
    assert.equal(init.error, undefined);
    assert.equal(init.result.serverInfo.name, 'gmv-google-shopping-feed-mcp');
    assert.equal(init.result.serverInfo.version, '1.0.0');
    session.notify('notifications/initialized', {});

    const list = await session.request('tools/list', {});
    assert.equal(list.error, undefined);
    const tools = list.result.tools;
    assert.equal(tools.length, 6);
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'audit_merchant_feed_file',
        'verify_gtin_barcodes',
        'optimize_shopping_title',
        'diagnose_gmc_disapprovals',
        'audit_variant_attribute_matrix',
        'calculate_shopping_bid_roas',
      ],
    );

    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} readOnlyHint`);
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} destructiveHint`);
      assert.equal(tool.annotations?.idempotentHint, true, `${tool.name} idempotentHint`);
      assert.equal(tool.annotations?.openWorldHint, false, `${tool.name} openWorldHint`);
    }

    // Happy-path round-trip
    const okCall = await session.request('tools/call', {
      name: 'verify_gtin_barcodes',
      arguments: {
        barcodes: ['012345678905', '4006381333931'],
      },
    });
    assert.equal(okCall.error, undefined);
    assert.equal(Boolean(okCall.result.isError), false);
    assert.equal(okCall.result.content[0].type, 'text');
    assert.equal(okCall.result.structuredContent.summary.validCount, 2);

    // Invalid input -> clean isError: true
    const errCall = await session.request('tools/call', {
      name: 'audit_merchant_feed_file',
      arguments: {
        feedText: '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><rss><channel><item><g:id>1</g:id></item></channel></rss>',
      },
    });
    assert.equal(errCall.error, undefined);
    assert.equal(errCall.result.isError, true);
    assert.equal(errCall.result.structuredContent.error.code, 'UNSAFE_XML_DTD');

    // Follow-up confirms server stays healthy
    const bidCall = await session.request('tools/call', {
      name: 'calculate_shopping_bid_roas',
      arguments: {
        sellingPrice: 80,
        cogs: 24,
        shippingSubsidy: 5,
        paymentFeePct: 2.9,
        returnRatePct: 5,
        targetNetProfitMarginPct: 15,
        conversionRatePct: 3.0,
      },
    });
    assert.equal(bidCall.error, undefined);
    assert.equal(Boolean(bidCall.result.isError), false);
    assert.equal(bidCall.result.structuredContent.bidTiers.length, 3);
  } finally {
    await session.close();
  }
});
