'use strict';

const StellarSdk = require('@stellar/stellar-sdk');
const { evaluatePayment } = require('./policy');

const TESTNET_HORIZON = 'https://horizon-testnet.stellar.org';

function toStellarAsset(asset) {
  if (!asset || asset.code === 'XLM') return StellarSdk.Asset.native();
  return new StellarSdk.Asset(asset.code, asset.issuer);
}

/**
 * Build and sign a Stellar payment only when the sealed mandate allows it.
 * HOLD/BLOCK never reach TransactionBuilder, so a changed recipient cannot
 * become a signed transaction through this adapter.
 */
async function buildSealedPayment({ mandate, payment, sourceKeypair, horizonUrl = TESTNET_HORIZON }) {
  const decision = evaluatePayment(mandate, payment);
  if (decision.verdict !== 'ALLOW') {
    const error = new Error(`SegelAI ${decision.verdict}: payment was not built or signed.`);
    error.decision = decision;
    throw error;
  }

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
  const { tx, decision, server } = await buildSealedPayment(options);
  const result = await server.submitTransaction(tx);
  return { decision, hash: result.hash, ledger: result.ledger, result };
}

module.exports = { TESTNET_HORIZON, toStellarAsset, buildSealedPayment, submitSealedPayment };
