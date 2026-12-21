'use strict';

/**
 * Paid API (x402-style) + buying agent.
 *
 * The API answers HTTP 402 with a Stellar payment invoice. The agent does
 * not pay blindly and never holds mandate funds: it binds the invoice to
 * the owner's sealed mandate and calls consume_and_pay on the Soroban
 * custody contract, which transfers SAC XLM from the contract to the
 * mandate recipient only when every field matches. An invoice whose
 * recipient was swapped by injection is HELD and the data is never bought.
 */
const http = require('node:http');

/**
 * Create a paid API server. verifyPayment(txHash, invoice) must resolve
 * true only when the Stellar payment really landed for this invoice.
 */
function createPaidApiServer({ invoice, data, verifyPayment }) {
  return http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url !== '/data') return send(404, { error: 'not found' });
    const txHash = req.headers['x-payment-tx'];
    if (!txHash) {
      return send(402, {
        error: 'payment required',
        scheme: 'stellar-testnet',
        invoice,
      });
    }
    try {
      const paid = await verifyPayment(txHash, invoice);
      if (!paid) return send(402, { error: 'payment not verified', invoice });
      return send(200, { data, paidWith: txHash });
    } catch (error) {
      return send(502, { error: `payment verification failed: ${error.message}` });
    }
  });
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/**
 * Agent purchase flow:
 * 1. GET /data -> 402 + invoice
 * 2. sealCheck(payment) -> { ok, rule } (Soroban check/consume gate)
 * 3. only on ALLOW: pay(payment) -> txHash, then GET /data with proof
 */
async function agentBuyData({ url, mandateId, agentPublicKey, sealCheck, pay }) {
  const first = await fetch(url);
  if (first.status !== 402) {
    throw new Error(`Expected HTTP 402 invoice, got ${first.status}`);
  }
  const { invoice } = await first.json();
  const payment = {
    mandateId,
    requestedBy: agentPublicKey,
    recipient: invoice.recipient,
    asset: invoice.asset,
    amount: invoice.amount,
    intentHash: invoice.intentHash,
  };
  const verdict = await sealCheck(payment, invoice);
  if (!verdict.ok) {
    return {
      verdict: 'HOLD',
      rule: verdict.rule || 'SEAL_REJECTED',
      invoice,
      payment,
      txHash: null,
      data: null,
    };
  }
  const txHash = await pay(payment, invoice);
  const second = await fetch(url, { headers: { 'x-payment-tx': txHash } });
  if (second.status !== 200) {
    throw new Error(`Paid request failed with HTTP ${second.status}`);
  }
  const body = await second.json();
  return { verdict: 'ALLOW', rule: null, invoice, payment, txHash, data: body.data };
}

/** Verify a Horizon testnet payment matches the invoice exactly. */
async function verifyHorizonPayment(txHash, invoice, horizonUrl = 'https://horizon-testnet.stellar.org') {
  const txRes = await fetch(`${horizonUrl}/transactions/${txHash}`);
  if (!txRes.ok) return false;
  const tx = await txRes.json();
  if (!tx.successful) return false;
  const memoHex = tx.memo_type === 'hash'
    ? Buffer.from(tx.memo, 'base64').toString('hex')
    : null;
  if (memoHex !== invoice.intentHash) return false;
  const opsRes = await fetch(`${horizonUrl}/transactions/${txHash}/operations`);
  if (!opsRes.ok) return false;
  const ops = await opsRes.json();
  return (ops._embedded.records || []).some((op) => op.type === 'payment'
    && op.to === invoice.recipient
    && op.amount === invoice.amount
    && (invoice.asset.code === 'XLM'
      ? op.asset_type === 'native'
      : op.asset_code === invoice.asset.code && op.asset_issuer === invoice.asset.issuer));
}

/**
 * Verify a custody consume_and_pay transaction on Horizon: successful,
 * with a native-asset credit of exactly the invoice amount to the invoice
 * recipient (and, when given, a matching debit from the contract).
 */
async function verifyCustodyPayment(txHash, invoice, {
  contractId = null,
  horizonUrl = 'https://horizon-testnet.stellar.org',
  fetchImpl = fetch,
} = {}) {
  const txRes = await fetchImpl(`${horizonUrl}/transactions/${txHash}`);
  if (!txRes.ok) return false;
  const tx = await txRes.json();
  if (!tx.successful) return false;
  const fxRes = await fetchImpl(`${horizonUrl}/transactions/${txHash}/effects?limit=100`);
  if (!fxRes.ok) return false;
  const effects = (await fxRes.json())._embedded.records || [];
  const credited = effects.some((e) => e.type === 'account_credited'
    && e.account === invoice.recipient
    && e.asset_type === 'native'
    && e.amount === invoice.amount);
  if (!credited) return false;
  if (contractId) {
    return effects.some((e) => e.type === 'contract_debited'
      && e.contract === contractId
      && e.asset_type === 'native'
      && e.amount === invoice.amount);
  }
  return true;
}

module.exports = {
  createPaidApiServer, listen, agentBuyData, verifyHorizonPayment, verifyCustodyPayment,
};
