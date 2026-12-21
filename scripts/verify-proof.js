'use strict';

/**
 * One-command proof verification: npm run verify
 *
 * Checks evidence/testnet-proof.json (proof v2), proof v1, and proof v3
 * (Soroban registry + paid-API agent) when present:
 *  - audit hash-chain recomputes and is valid
 *  - owner mandate signature verifies (v2; v1 is labelled unsigned)
 *  - the ALLOW transaction exists on Horizon testnet
 *  - the transaction memo hash equals the sealed intent hash
 *  - the replay attempt was rejected with no second transaction (v2)
 */
const fs = require('node:fs');
const path = require('node:path');
const { AuditChain } = require('../src/audit');
const { verifyMandateSignature } = require('../src/mandate');

const HORIZON = 'https://horizon-testnet.stellar.org';

async function verifyFile(file) {
  const evidence = JSON.parse(fs.readFileSync(file, 'utf8'));
  const label = path.basename(file);
  const checks = [];

  const audit = new AuditChain(evidence.audit || []);
  checks.push(['audit chain valid', audit.verify() === true]);

  if (evidence.mandate) {
    checks.push(['owner mandate signature valid', verifyMandateSignature(evidence.mandate)]);
  } else {
    console.log(`${label}: proof v1 (unsigned mandate, labelled honestly)`);
  }

  const txHash = evidence.allowed && evidence.allowed.txHash;
  const response = await fetch(`${HORIZON}/transactions/${txHash}`);
  checks.push(['tx exists on Horizon testnet', response.ok]);
  if (response.ok) {
    const tx = await response.json();
    const memoHex = tx.memo_type === 'hash'
      ? Buffer.from(tx.memo, 'base64').toString('hex')
      : null;
    checks.push(['memo hash == intent hash', memoHex === evidence.intentHash]);
    checks.push(['tx successful', tx.successful === true]);
  }

  if (evidence.contract) {
    checks.push(['contract id present', /^C[A-Z2-7]{55}$/.test(evidence.contract.id || '')]);
    for (const [name, hash] of [
      ['deploy tx exists on Horizon testnet', evidence.contract.deployTxHash],
      ['register tx exists on Horizon testnet', evidence.contract.registerTxHash],
      ['consume tx exists on Horizon testnet', evidence.contract.consumeTxHash],
    ]) {
      const res = await fetch(`${HORIZON}/transactions/${hash}`);
      let successful = false;
      if (res.ok) successful = (await res.json()).successful === true;
      checks.push([name, res.ok && successful]);
    }
    checks.push([
      'injected recipient rejected by contract',
      evidence.contract.injectedCheck.ok === false
        && evidence.contract.injectedCheck.rule === 'RECIPIENT_CHANGED',
    ]);
    checks.push([
      'agent API: legit data received, injected invoice held',
      evidence.agentApi.legit.verdict === 'ALLOW'
        && evidence.agentApi.legit.dataReceived === true
        && evidence.agentApi.injected.verdict === 'HOLD'
        && evidence.agentApi.injected.dataReceived === false
        && evidence.agentApi.injected.paymentBuilt === false,
    ]);
  }

  if (evidence.replay) {
    checks.push([
      'replay rejected, no second tx',
      evidence.replay.verdict === 'BLOCK'
        && evidence.replay.rules.includes('REPLAY')
        && evidence.replay.transactionBuilt === false,
    ]);
  }

  let ok = true;
  for (const [name, passed] of checks) {
    console.log(`${label}: ${passed ? 'PASS' : 'FAIL'} ${name}`);
    if (!passed) ok = false;
  }
  return ok;
}

async function main() {
  const dir = path.join(__dirname, '..', 'evidence');
  const files = ['testnet-proof-v3.json', 'testnet-proof.json', 'testnet-proof-v1.json']
    .map((name) => path.join(dir, name))
    .filter((file) => fs.existsSync(file));
  if (!files.length) throw new Error('No evidence files found.');
  let ok = true;
  for (const file of files) {
    if (!(await verifyFile(file))) ok = false;
  }
  console.log(ok ? 'All proof checks passed.' : 'Proof verification FAILED.');
  if (!ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
