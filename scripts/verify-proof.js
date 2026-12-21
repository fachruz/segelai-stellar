'use strict';

/**
 * One-command proof verification: npm run verify
 *
 * Checks proof v5 (Soroban custody + owner withdraw + paid-API agent),
 * v4, v3, v2, and v1
 * when present:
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
const { verifyCustodyPayment } = require('../src/agent-api');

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
    if (!evidence.custody) {
      const memoHex = tx.memo_type === 'hash'
        ? Buffer.from(tx.memo, 'base64').toString('hex')
        : null;
      checks.push(['memo hash == intent hash', memoHex === evidence.intentHash]);
    }
    checks.push(['tx successful', tx.successful === true]);
  }
  if (evidence.custody) {
    const c = evidence.custody;
    checks.push(['custody funded amount recorded', c.fundedAmount === '5.0000000']);
    checks.push(['recipient received exactly 1 XLM from custody', c.recipientDeltaStroops === '10000000']);
    checks.push(['contract custody decreased exactly 1 XLM', c.contractDeltaStroops === '-10000000']);
    const fundRes = await fetch(`${HORIZON}/transactions/${c.fundTxHash}`);
    let fundOk = false;
    if (fundRes.ok) fundOk = (await fundRes.json()).successful === true;
    checks.push(['custody fund tx exists on Horizon testnet', fundRes.ok && fundOk]);
    checks.push([
      'custody transfer contract -> mandate recipient on Horizon',
      await verifyCustodyPayment(txHash, {
        recipient: evidence.supplier, amount: evidence.allowed.amount,
      }, { contractId: evidence.contract.id }),
    ]);
    if (c.withdraw) {
      const w = c.withdraw;
      checks.push(['owner withdrew exactly 4 XLM leftover custody', w.amount === '4.0000000']);
      checks.push(['contract custody emptied by withdraw', w.balancesFinal.contractStroops === '0'
        && w.contractDeltaStroops === '-40000000']);
      checks.push(['owner balance rose by withdraw minus tx fee',
        BigInt(w.ownerDeltaStroops) === 40000000n - BigInt(w.feeChargedStroops)]);
      const wRes = await fetch(`${HORIZON}/transactions/${w.txHash}`);
      let wOk = false;
      if (wRes.ok) wOk = (await wRes.json()).successful === true;
      checks.push(['withdraw tx exists and successful on Horizon testnet', wRes.ok && wOk]);
      checks.push([
        'withdraw transfer contract -> owner on Horizon',
        await verifyCustodyPayment(w.txHash, {
          recipient: evidence.owner, amount: w.amount,
        }, { contractId: evidence.contract.id }),
      ]);
    }
    if (evidence.contract.failedRejectTxHash) {
      const failRes = await fetch(`${HORIZON}/transactions/${evidence.contract.failedRejectTxHash}`);
      let failed = false;
      if (failRes.ok) failed = (await failRes.json()).successful === false;
      checks.push(['rejected consume_and_pay landed as failed tx on Horizon', failRes.ok && failed]);
    }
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
  const files = ['testnet-proof-v5.json', 'testnet-proof-v4.json', 'testnet-proof-v3.json', 'testnet-proof.json', 'testnet-proof-v1.json']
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
