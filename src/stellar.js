'use strict';

const StellarSdk = require('@stellar/stellar-sdk');
const { evaluatePayment, RULES } = require('./policy');
const { verifyMandateSignature } = require('./mandate');

const TESTNET_HORIZON = 'https://horizon-testnet.stellar.org';

function toStellarAsset(asset) {
  if (!asset || asset.code === 'XLM') return StellarSdk.Asset.native();
  return new StellarSdk.Asset(asset.code, asset.issuer);
}

function blocked(rule, message) {
  const error = new Error(`SegelAI BLOCK: ${message} Payment was not built or signed.`);
  error.decision = { verdict: 'BLOCK', violations: [{ rule, message }] };
  return error;
}

/**
 * Pre-signing gate: owner signature must verify, the intent must not be
 * a replay, and the deterministic policy must ALLOW. Anything else is
 * rejected before TransactionBuilder is reached.
 */
function checkSealedPayment({ mandate, payment, registry = null, now = new Date() }) {
  if (!mandate || typeof mandate.signature !== 'string' || !mandate.signature) {
    throw blocked(RULES.UNSIGNED_MANDATE, 'mandate has no owner signature.');
  }
  if (!verifyMandateSignature(mandate)) {
    throw blocked(RULES.INVALID_SIGNATURE, 'mandate signature does not verify (missing, wrong signer, or mandate altered after signing).');
  }
  if (registry && payment && registry.isConsumed(mandate.id, payment.intentHash)) {
    throw blocked(RULES.REPLAY, 'this mandate intent was already used.');
  }
  const decision = evaluatePayment(mandate, payment, now);
  if (decision.verdict !== 'ALLOW') {
    const error = new Error(`SegelAI ${decision.verdict}: payment was not built or signed.`);
    error.decision = decision;
    throw error;
  }
  return decision;
}

async function buildSealedPayment({ mandate, payment, sourceKeypair, registry = null, horizonUrl = TESTNET_HORIZON, skipReplayCheck = false }) {
  const decision = checkSealedPayment({ mandate, payment, registry: skipReplayCheck ? null : registry });

  const server = new StellarSdk.Horizon.Server(horizonUrl);
  const account = await server.loadAccount(sourceKeypair.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(StellarSdk.Operation.payment({
      destination: payment.recipient,
      asset: toStellarAsset(payment.asset),
      amount: payment.amount,
    }))
    // Bind the on-chain payment to the exact approved intent.
    .addMemo(StellarSdk.Memo.hash(Buffer.from(payment.intentHash, 'hex')))
    .setTimeout(180)
    .build();

  tx.sign(sourceKeypair);
  return { tx, decision, server };
}

async function submitSealedPayment(options) {
  const { mandate, payment, registry = null } = options;
  // Gate first (signature, replay, policy), then consume the intent
  // before submitting so a concurrent retry cannot double-spend it.
  // If the Stellar submission itself fails, the consumption is released.
  checkSealedPayment({ mandate, payment, registry });
  if (registry) registry.consume(mandate.id, payment.intentHash);
  try {
    const { tx, decision, server } = await buildSealedPayment({ ...options, skipReplayCheck: true });
    const result = await server.submitTransaction(tx);
    if (registry) registry.attachTxHash(mandate.id, payment.intentHash, result.hash);
    return { decision, hash: result.hash, ledger: result.ledger, result };
  } catch (error) {
    if (registry) registry.release(mandate.id, payment.intentHash);
    throw error;
  }
}

module.exports = {
  TESTNET_HORIZON,
  toStellarAsset,
  checkSealedPayment,
  buildSealedPayment,
  submitSealedPayment,
};
