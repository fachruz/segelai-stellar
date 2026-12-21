'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPaidApiServer, listen, agentBuyData, verifyCustodyPayment } = require('../src/agent-api');

const supplier = 'G' + 'A'.repeat(55);
const attacker = 'G' + 'B'.repeat(55);
const agent = 'G' + 'C'.repeat(55);
const invoice = {
  invoiceId: 'INV-001',
  recipient: supplier,
  asset: { code: 'XLM' },
  amount: '1.0000000',
  intentHash: 'a'.repeat(64),
};

async function withServer(invoiceOverride, fn) {
  const server = createPaidApiServer({
    invoice: { ...invoice, ...invoiceOverride },
    data: { price: 42 },
    verifyPayment: async (txHash) => txHash === 'tx-ok',
  });
  const port = await listen(server);
  try {
    return await fn(`http://127.0.0.1:${port}/data`);
  } finally {
    server.close();
  }
}

test('agent pays only after seal ALLOW and receives data', async () => {
  await withServer({}, async (url) => {
    let paid = false;
    const result = await agentBuyData({
      url,
      mandateId: 'mandate-1',
      agentPublicKey: agent,
      sealCheck: async (payment) => ({ ok: payment.recipient === supplier }),
      pay: async () => { paid = true; return 'tx-ok'; },
    });
    assert.equal(result.verdict, 'ALLOW');
    assert.equal(paid, true);
    assert.deepEqual(result.data, { price: 42 });
  });
});

test('injected recipient in invoice is HELD and data is never bought', async () => {
  await withServer({ recipient: attacker }, async (url) => {
    let paid = false;
    const result = await agentBuyData({
      url,
      mandateId: 'mandate-1',
      agentPublicKey: agent,
      sealCheck: async (payment) => (payment.recipient === supplier
        ? { ok: true }
        : { ok: false, rule: 'RECIPIENT_CHANGED' }),
      pay: async () => { paid = true; return 'tx-ok'; },
    });
    assert.equal(result.verdict, 'HOLD');
    assert.equal(result.rule, 'RECIPIENT_CHANGED');
    assert.equal(paid, false);
    assert.equal(result.data, null);
    assert.equal(result.txHash, null);
  });
});

test('unpaid request gets HTTP 402 invoice', async () => {
  await withServer({}, async (url) => {
    const res = await fetch(url);
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.invoice.recipient, supplier);
    assert.equal(body.invoice.intentHash, invoice.intentHash);
  });
});

test('custody payment verification requires contract debit and recipient credit', async () => {
  const contractId = 'C' + 'D'.repeat(55);
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () => (url.includes('/effects')
      ? { _embedded: { records: [
        { type: 'contract_debited', account: agent, contract: contractId, asset_type: 'native', amount: '1.0000000' },
        { type: 'account_credited', account: supplier, asset_type: 'native', amount: '1.0000000' },
      ] } }
      : { successful: true }),
  });
  assert.equal(await verifyCustodyPayment('tx1', invoice, { contractId, fetchImpl }), true);
  assert.equal(await verifyCustodyPayment('tx1', { ...invoice, recipient: attacker }, { contractId, fetchImpl }), false);
  assert.equal(await verifyCustodyPayment('tx1', invoice, { contractId: 'C' + 'E'.repeat(55), fetchImpl }), false);
});
