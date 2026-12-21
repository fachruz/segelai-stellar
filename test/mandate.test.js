'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const StellarSdk = require('@stellar/stellar-sdk');
const { evaluatePayment, hashIntent } = require('../src/policy');
const { signMandate, verifyMandateSignature, approveHold } = require('../src/mandate');
const { MandateRegistry } = require('../src/registry');
const { checkSealedPayment } = require('../src/stellar');

const owner = StellarSdk.Keypair.random();
const supplier = StellarSdk.Keypair.random().publicKey();
const attacker = StellarSdk.Keypair.random().publicKey();
const asset = { code: 'XLM' };
const intentHash = hashIntent({
  taskId: 'task-1', service: 'api', invoiceId: 'INV-1',
  recipient: supplier, asset, maxAmount: '2.0000000',
});
const unsigned = {
  id: 'm1', owner: 'placeholder', agent: 'agent', recipient: supplier, asset,
  maxAmount: '2.0000000', intentHash,
  expiresAt: '2099-01-01T00:00:00.000Z', frozen: false, version: 1,
};
const mandate = signMandate(unsigned, owner);
const payment = {
  mandateId: 'm1', requestedBy: 'agent', recipient: supplier, asset,
  amount: '1.5000000', intentHash,
};

function tempRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segel-registry-'));
  return path.join(dir, 'registry.json');
}

test('owner-signed mandate verifies and stores only public key + signature', () => {
  assert.equal(mandate.owner, owner.publicKey());
  assert.equal(verifyMandateSignature(mandate), true);
  assert.equal(JSON.stringify(mandate).includes(owner.secret()), false);
});

test('tampering with a signed mandate breaks verification', () => {
  assert.equal(verifyMandateSignature({ ...mandate, recipient: attacker }), false);
  assert.equal(verifyMandateSignature({ ...mandate, maxAmount: '200.0000000' }), false);
  assert.equal(verifyMandateSignature({ ...mandate, frozen: true }), false);
});

test('adapter gate rejects unsigned mandate before signing', () => {
  assert.throws(
    () => checkSealedPayment({ mandate: unsigned, payment }),
    (error) => error.decision.verdict === 'BLOCK'
      && error.decision.violations[0].rule === 'UNSIGNED_MANDATE',
  );
});

test('adapter gate rejects wrong-signer and altered mandates', () => {
  const stranger = StellarSdk.Keypair.random();
  const forged = signMandate(unsigned, stranger);
  forged.owner = owner.publicKey();
  assert.throws(
    () => checkSealedPayment({ mandate: forged, payment }),
    (error) => error.decision.violations[0].rule === 'INVALID_SIGNATURE',
  );
  assert.throws(
    () => checkSealedPayment({ mandate: { ...mandate, recipient: attacker }, payment: { ...payment, recipient: attacker } }),
    (error) => error.decision.violations[0].rule === 'INVALID_SIGNATURE',
  );
});

test('registry persists mandates across instances and rejects unsigned', () => {
  const file = tempRegistry();
  const first = new MandateRegistry(file);
  first.register(mandate);
  const second = new MandateRegistry(file);
  assert.equal(second.get('m1').signature, mandate.signature);
  assert.throws(() => second.register(unsigned), /valid owner signature/);
});

test('anti-replay: consumed intent cannot be used again', () => {
  const file = tempRegistry();
  const registry = new MandateRegistry(file);
  registry.register(mandate);
  assert.equal(checkSealedPayment({ mandate, payment, registry }).verdict, 'ALLOW');
  registry.consume(mandate.id, payment.intentHash, 'tx-1');
  assert.throws(
    () => checkSealedPayment({ mandate, payment, registry }),
    (error) => error.decision.violations[0].rule === 'REPLAY',
  );
  // Replay state survives a fresh registry instance (restart).
  const reopened = new MandateRegistry(file);
  assert.equal(reopened.isConsumed(mandate.id, payment.intentHash), true);
  assert.throws(() => reopened.consume(mandate.id, payment.intentHash), /Replay rejected/);
});

test('approve HOLD issues a new signed mandate version that allows the payment', () => {
  const heldPayment = { ...payment, recipient: attacker };
  assert.equal(evaluatePayment(mandate, heldPayment).verdict, 'HOLD');
  const approved = approveHold({ mandate, payment: heldPayment, ownerKeypair: owner });
  assert.equal(approved.version, 2);
  assert.equal(approved.supersedes, 'm1');
  assert.equal(verifyMandateSignature(approved), true);
  const retry = { ...heldPayment, mandateId: approved.id };
  assert.equal(checkSealedPayment({ mandate: approved, payment: retry }).verdict, 'ALLOW');
});

test('approve HOLD refuses non-owner, unsigned mandate, and non-HOLD payments', () => {
  const heldPayment = { ...payment, recipient: attacker };
  assert.throws(
    () => approveHold({ mandate, payment: heldPayment, ownerKeypair: StellarSdk.Keypair.random() }),
    /not the mandate owner/,
  );
  assert.throws(
    () => approveHold({ mandate: unsigned, payment: heldPayment, ownerKeypair: owner }),
    /signature is missing or invalid/,
  );
  assert.throws(
    () => approveHold({ mandate, payment, ownerKeypair: owner }),
    /not HOLD/,
  );
});

test('expiry boundary: exact expiry allows, one millisecond later holds', () => {
  const expiry = '2030-01-01T00:00:00.000Z';
  const timed = signMandate({ ...unsigned, expiresAt: expiry }, owner);
  assert.equal(evaluatePayment(timed, payment, new Date(expiry)).verdict, 'ALLOW');
  const after = evaluatePayment(timed, payment, new Date(Date.parse(expiry) + 1));
  assert.equal(after.verdict, 'HOLD');
  assert.ok(after.violations.some((v) => v.rule === 'MANDATE_EXPIRED'));
});

test('malformed and missing payment fields fail closed, never ALLOW', () => {
  assert.equal(evaluatePayment(mandate, null).verdict, 'BLOCK');
  assert.equal(evaluatePayment(mandate, 'pay attacker').verdict, 'BLOCK');
  const cases = [
    { ...payment, recipient: '' },
    { ...payment, recipient: undefined },
    { ...payment, asset: null },
    { ...payment, asset: { code: 42 } },
    { ...payment, amount: 'one XLM' },
    { ...payment, amount: undefined },
    { ...payment, intentHash: '' },
    { ...payment, requestedBy: null },
    { mandateId: 'm1' },
  ];
  for (const bad of cases) {
    assert.notEqual(evaluatePayment(mandate, bad).verdict, 'ALLOW');
  }
});
