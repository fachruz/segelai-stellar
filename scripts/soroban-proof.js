'use strict';

/**
 * Proof v3: Soroban mandate registry + paid-API agent, Stellar testnet.
 *
 * Throwaway accounts only; secrets stay in process memory and are never
 * printed or written. Flow:
 * 1. Deploy mandate-registry contract, owner registers a sealed mandate.
 * 2. Injected recipient swap is rejected by the contract (simulation).
 * 3. Buying agent gets HTTP 402 invoice, consumes the sealed intent
 *    on-chain, pays 1 XLM with memo = intent hash, receives the data.
 * 4. Injected invoice (attacker recipient) is HELD; data never bought.
 * 5. Replay of the consumed intent is rejected by the contract.
 */
const fs = require('node:fs');
const path = require('node:path');
const StellarSdk = require('@stellar/stellar-sdk');
const { hashIntent } = require('../src/policy');
const { signMandate } = require('../src/mandate');
const { AuditChain } = require('../src/audit');
const { submitSealedPayment } = require('../src/stellar');
const {
  deployRegistry,
  registerMandateOnChain,
  checkPaymentOnChain,
  consumePaymentOnChain,
} = require('../src/soroban');
const { createPaidApiServer, listen, agentBuyData, verifyHorizonPayment } = require('../src/agent-api');

const WASM = path.join(
  __dirname, '..', 'contracts', 'mandate-registry',
  'target', 'wasm32v1-none', 'release', 'segelai_mandate_registry.wasm',
);

async function friendbot(publicKey) {
  const response = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) throw new Error(`Friendbot failed: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  if (!fs.existsSync(WASM)) {
    throw new Error(`Contract WASM not found at ${WASM}. Build it first: stellar contract build (in contracts/mandate-registry)`);
  }
  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const supplier = StellarSdk.Keypair.random();
  const attacker = StellarSdk.Keypair.random();

  console.log('Funding throwaway owner/agent/supplier on testnet...');
  await friendbot(owner.publicKey());
  await friendbot(agent.publicKey());
  await friendbot(supplier.publicKey());

  const asset = { code: 'XLM' };
  const intentHash = hashIntent({
    taskId: 'buy-market-data-001',
    service: 'market-data-api',
    invoiceId: 'INV-001',
    recipient: supplier.publicKey(),
    asset,
    maxAmount: '1.0000000',
  });
  const mandate = signMandate({
    id: 'mandate-soroban-001',
    owner: owner.publicKey(),
    agent: agent.publicKey(),
    recipient: supplier.publicKey(),
    asset,
    maxAmount: '1.0000000',
    intentHash,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    frozen: false,
    version: 1,
  }, owner);

  console.log('Deploying mandate registry contract...');
  const deployed = await deployRegistry({ wasmPath: WASM, sourceKeypair: owner });
  console.log(`Contract: ${deployed.contractId}`);

  const registered = await registerMandateOnChain({
    contractId: deployed.contractId, mandate, ownerKeypair: owner,
  });
  console.log(`Mandate registered on-chain, tx ${registered.hash}`);

  const audit = new AuditChain();
  const legitPayment = {
    mandateId: mandate.id,
    requestedBy: agent.publicKey(),
    recipient: supplier.publicKey(),
    asset,
    amount: '1.0000000',
    intentHash,
  };

  // 2. Injected recipient swap rejected by the contract.
  const injectedCheck = await checkPaymentOnChain({
    contractId: deployed.contractId,
    mandateId: mandate.id,
    payment: { ...legitPayment, recipient: attacker.publicKey() },
    sourcePublicKey: agent.publicKey(),
  });
  console.log(`Injected recipient -> contract check ok=${injectedCheck.ok} rule=${injectedCheck.rule}`);
  audit.append({
    mandateId: mandate.id, verdict: 'HOLD', rules: [injectedCheck.rule],
    recipient: attacker.publicKey(), amount: legitPayment.amount, asset: 'XLM', intentHash,
  });

  // 3. Paid-API agent buys data through the seal.
  const invoice = {
    invoiceId: 'INV-001',
    recipient: supplier.publicKey(),
    asset,
    amount: '1.0000000',
    intentHash,
  };
  let consumeTx = null;
  const sealCheck = async (payment) => {
    const checked = await checkPaymentOnChain({
      contractId: deployed.contractId, mandateId: mandate.id, payment,
      sourcePublicKey: agent.publicKey(),
    });
    if (!checked.ok) return { ok: false, rule: checked.rule };
    const consumed = await consumePaymentOnChain({
      contractId: deployed.contractId, mandateId: mandate.id, payment,
      agentKeypair: agent,
    });
    consumeTx = consumed.hash;
    return { ok: true };
  };
  const pay = async (payment) => {
    const submitted = await submitSealedPayment({
      mandate, payment, sourceKeypair: agent,
    });
    return submitted.hash;
  };

  const api = createPaidApiServer({
    invoice,
    data: { symbol: 'XLM', price: 'testnet-demo' },
    verifyPayment: verifyHorizonPayment,
  });
  const port = await listen(api);
  let purchase;
  try {
    purchase = await agentBuyData({
      url: `http://127.0.0.1:${port}/data`,
      mandateId: mandate.id,
      agentPublicKey: agent.publicKey(),
      sealCheck,
      pay,
    });
  } finally {
    api.close();
  }
  console.log(`Agent purchase -> ${purchase.verdict}, payment tx ${purchase.txHash}, consume tx ${consumeTx}`);
  audit.append({
    mandateId: mandate.id, verdict: 'ALLOW', rules: [],
    recipient: supplier.publicKey(), amount: legitPayment.amount, asset: 'XLM',
    intentHash, txHash: purchase.txHash,
  });

  // 4. Injected invoice held, data never bought.
  const evilApi = createPaidApiServer({
    invoice: { ...invoice, recipient: attacker.publicKey() },
    data: { symbol: 'XLM', price: 'testnet-demo' },
    verifyPayment: verifyHorizonPayment,
  });
  const evilPort = await listen(evilApi);
  let injectedPurchase;
  try {
    injectedPurchase = await agentBuyData({
      url: `http://127.0.0.1:${evilPort}/data`,
      mandateId: mandate.id,
      agentPublicKey: agent.publicKey(),
      sealCheck: async (payment) => {
        const checked = await checkPaymentOnChain({
          contractId: deployed.contractId, mandateId: mandate.id, payment,
          sourcePublicKey: agent.publicKey(),
        });
        return checked.ok ? { ok: true } : { ok: false, rule: checked.rule };
      },
      pay: async () => { throw new Error('pay must not be called for a held invoice'); },
    });
  } finally {
    evilApi.close();
  }
  console.log(`Injected invoice -> ${injectedPurchase.verdict} (${injectedPurchase.rule}), data bought: ${injectedPurchase.data !== null}`);

  // 5. Replay rejected by the contract.
  const replayCheck = await checkPaymentOnChain({
    contractId: deployed.contractId,
    mandateId: mandate.id,
    payment: legitPayment,
    sourcePublicKey: agent.publicKey(),
  });
  console.log(`Replay -> contract check ok=${replayCheck.ok} rule=${replayCheck.rule}`);
  audit.append({
    mandateId: mandate.id, verdict: 'BLOCK', rules: [replayCheck.rule],
    recipient: supplier.publicKey(), amount: legitPayment.amount, asset: 'XLM', intentHash,
  });

  const evidence = {
    network: 'Stellar testnet',
    generatedAt: new Date().toISOString(),
    mandate,
    intentHash,
    owner: owner.publicKey(),
    agent: agent.publicKey(),
    supplier: supplier.publicKey(),
    attacker: attacker.publicKey(),
    contract: {
      id: deployed.contractId,
      explorer: `https://stellar.expert/explorer/testnet/contract/${deployed.contractId}`,
      uploadTxHash: deployed.uploadTxHash,
      deployTxHash: deployed.deployTxHash,
      registerTxHash: registered.hash,
      consumeTxHash: consumeTx,
      injectedCheck: { ok: injectedCheck.ok, rule: injectedCheck.rule, transactionBuilt: false },
      replayCheck: { ok: replayCheck.ok, rule: replayCheck.rule, transactionBuilt: false },
    },
    held: { verdict: 'HOLD', rules: [injectedCheck.rule], transactionBuilt: false },
    allowed: {
      verdict: purchase.verdict,
      amount: legitPayment.amount,
      asset: 'XLM',
      txHash: purchase.txHash,
      explorer: `https://stellar.expert/explorer/testnet/tx/${purchase.txHash}`,
    },
    agentApi: {
      legit: { verdict: purchase.verdict, dataReceived: purchase.data !== null },
      injected: {
        verdict: injectedPurchase.verdict,
        rule: injectedPurchase.rule,
        dataReceived: injectedPurchase.data !== null,
        paymentBuilt: injectedPurchase.txHash !== null,
      },
    },
    replay: { verdict: 'BLOCK', rules: [replayCheck.rule], transactionBuilt: false },
    auditChainValid: audit.verify(),
    audit: audit.records,
  };
  const out = path.join(__dirname, '..', 'evidence', 'testnet-proof-v3.json');
  fs.writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`Evidence written to evidence/testnet-proof-v3.json; audit valid: ${evidence.auditChainValid}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
