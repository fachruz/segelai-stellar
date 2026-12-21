'use strict';

/**
 * Live Stellar testnet proof.
 *
 * Creates throwaway testnet accounts in memory, funds the payer through
 * Friendbot, proves an injected recipient change is held before signing,
 * then submits the sealed payment and records public evidence only.
 * Secret keys are never printed or written to disk.
 */
const fs = require('node:fs');
const path = require('node:path');
const StellarSdk = require('@stellar/stellar-sdk');
const { evaluatePayment, hashIntent } = require('../src/policy');
const { AuditChain } = require('../src/audit');
const { submitSealedPayment } = require('../src/stellar');

async function friendbot(publicKey) {
  const response = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) throw new Error(`Friendbot failed for ${publicKey}: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const payer = StellarSdk.Keypair.random();
  const supplier = StellarSdk.Keypair.random();
  const attacker = StellarSdk.Keypair.random();

  console.log('Funding throwaway payer + supplier on Stellar testnet...');
  await friendbot(payer.publicKey());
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
  const mandate = {
    id: 'mandate-testnet-001',
    owner: 'owner-demo',
    agent: 'agent-demo',
    recipient: supplier.publicKey(),
    asset,
    maxAmount: '1.0000000',
    intentHash,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    frozen: false,
    version: 1,
  };
  const legit = {
    mandateId: mandate.id,
    requestedBy: mandate.agent,
    recipient: supplier.publicKey(),
    asset,
    amount: '1.0000000',
    intentHash,
  };
  const injected = { ...legit, recipient: attacker.publicKey() };

  const audit = new AuditChain();
  const held = evaluatePayment(mandate, injected);
  audit.append({
    mandateId: mandate.id, verdict: held.verdict,
    rules: held.violations.map((v) => v.rule),
    recipient: injected.recipient, amount: injected.amount,
    asset: 'XLM', intentHash,
  });
  console.log(`Injected recipient change -> ${held.verdict} (${held.violations.map((v) => v.rule).join(', ')}); no transaction built.`);

  const submitted = await submitSealedPayment({
    mandate, payment: legit, sourceKeypair: payer,
  });
  audit.append({
    mandateId: mandate.id, verdict: submitted.decision.verdict, rules: [],
    recipient: legit.recipient, amount: legit.amount, asset: 'XLM',
    intentHash, txHash: submitted.hash,
  });
  console.log(`Sealed payment -> ALLOW, testnet tx ${submitted.hash}`);

  const evidence = {
    network: 'Stellar testnet',
    generatedAt: new Date().toISOString(),
    payer: payer.publicKey(),
    supplier: supplier.publicKey(),
    attacker: attacker.publicKey(),
    intentHash,
    held: { verdict: held.verdict, rules: held.violations.map((v) => v.rule), transactionBuilt: false },
    allowed: {
      verdict: submitted.decision.verdict,
      amount: legit.amount,
      asset: 'XLM',
      txHash: submitted.hash,
      ledger: submitted.ledger,
      explorer: `https://stellar.expert/explorer/testnet/tx/${submitted.hash}`,
    },
    auditChainValid: audit.verify(),
    audit: audit.records,
  };
  const out = path.join(__dirname, '..', 'evidence', 'testnet-proof.json');
  fs.writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`Evidence written to evidence/testnet-proof.json; audit valid: ${evidence.auditChainValid}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
