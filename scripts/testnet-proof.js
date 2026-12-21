'use strict';

/**
 * Live Stellar testnet proof v2.
 *
 * Throwaway accounts in memory only. The owner signs the mandate with a
 * Stellar keypair, the mandate is stored in a persistent file registry,
 * an injected recipient change is held before signing, the sealed payment
 * lands on testnet, and replaying the same intent is rejected with no
 * second transaction. Secret keys are never printed or written to disk.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const StellarSdk = require('@stellar/stellar-sdk');
const { evaluatePayment, hashIntent } = require('../src/policy');
const { AuditChain } = require('../src/audit');
const { signMandate, verifyMandateSignature, signatureHash } = require('../src/mandate');
const { MandateRegistry } = require('../src/registry');
const { submitSealedPayment } = require('../src/stellar');

async function friendbot(publicKey) {
  const response = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) throw new Error(`Friendbot failed for ${publicKey}: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const owner = StellarSdk.Keypair.random();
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
  const mandate = signMandate({
    id: 'mandate-testnet-v2-001',
    owner: 'placeholder',
    agent: 'agent-demo',
    recipient: supplier.publicKey(),
    asset,
    maxAmount: '1.0000000',
    intentHash,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    frozen: false,
    version: 1,
  }, owner);
  console.log(`Owner-signed mandate: signature valid = ${verifyMandateSignature(mandate)}`);

  const registryFile = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'segel-proof-')),
    'registry.json',
  );
  const registry = new MandateRegistry(registryFile);
  registry.register(mandate);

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
  const auditBase = {
    mandateId: mandate.id, amount: legit.amount, asset: 'XLM', intentHash,
    owner: mandate.owner, mandateVersion: mandate.version,
    signatureHash: signatureHash(mandate),
  };

  const held = evaluatePayment(mandate, injected);
  audit.append({
    ...auditBase, verdict: held.verdict,
    rules: held.violations.map((v) => v.rule), recipient: injected.recipient,
  });
  console.log(`Injected recipient change -> ${held.verdict} (${held.violations.map((v) => v.rule).join(', ')}); no transaction built.`);

  const submitted = await submitSealedPayment({
    mandate, payment: legit, sourceKeypair: payer, registry,
  });
  audit.append({
    ...auditBase, verdict: submitted.decision.verdict, rules: [],
    recipient: legit.recipient, txHash: submitted.hash,
  });
  console.log(`Sealed payment -> ALLOW, testnet tx ${submitted.hash}`);

  let replay;
  try {
    await submitSealedPayment({ mandate, payment: legit, sourceKeypair: payer, registry });
    replay = { verdict: 'ALLOW', rules: [], transactionBuilt: true };
  } catch (error) {
    replay = {
      verdict: error.decision.verdict,
      rules: error.decision.violations.map((v) => v.rule),
      transactionBuilt: false,
    };
  }
  audit.append({
    ...auditBase, verdict: replay.verdict, rules: replay.rules,
    recipient: legit.recipient,
  });
  console.log(`Replay of used intent -> ${replay.verdict} (${replay.rules.join(', ')}); no second transaction.`);

  const evidence = {
    proofVersion: 2,
    signedMandate: true,
    network: 'Stellar testnet',
    generatedAt: new Date().toISOString(),
    owner: owner.publicKey(),
    payer: payer.publicKey(),
    supplier: supplier.publicKey(),
    attacker: attacker.publicKey(),
    mandate,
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
    replay,
    auditChainValid: audit.verify(),
    audit: audit.records,
  };
  const dir = path.join(__dirname, '..', 'evidence');
  for (const name of ['testnet-proof.json', 'testnet-proof-v2.json']) {
    fs.writeFileSync(path.join(dir, name), `${JSON.stringify(evidence, null, 2)}\n`);
  }
  console.log(`Evidence written to evidence/testnet-proof.json (v2); audit valid: ${evidence.auditChainValid}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
