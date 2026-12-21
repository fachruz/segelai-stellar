'use strict';

const StellarSdk = require('@stellar/stellar-sdk');
const { canonical, evaluatePayment, sha256Hex } = require('./policy');

/**
 * Owner-signed mandates.
 *
 * The owner signs the canonical mandate fields with a Stellar (ed25519)
 * keypair. Only the public key and signature are stored; the owner secret
 * is never printed, logged, or written to disk by this module.
 */

function unsignedMandate(mandate) {
  if (!mandate || typeof mandate !== 'object') return null;
  const { signature, ...rest } = mandate;
  return rest;
}

function mandatePayload(mandate) {
  return Buffer.from(canonical(unsignedMandate(mandate)), 'utf8');
}

function signMandate(mandate, ownerKeypair) {
  if (!mandate || typeof mandate !== 'object') throw new TypeError('mandate must be an object');
  if (!ownerKeypair || typeof ownerKeypair.publicKey !== 'function' || typeof ownerKeypair.sign !== 'function') {
    throw new TypeError('ownerKeypair must be a Stellar keypair');
  }
  const signed = { ...mandate, owner: ownerKeypair.publicKey() };
  delete signed.signature;
  signed.signature = Buffer.from(ownerKeypair.sign(mandatePayload(signed))).toString('base64');
  return signed;
}

function verifyMandateSignature(mandate) {
  try {
    if (!mandate || typeof mandate !== 'object') return false;
    if (typeof mandate.owner !== 'string' || typeof mandate.signature !== 'string') return false;
    const signature = Buffer.from(mandate.signature, 'base64');
    if (signature.length !== 64) return false;
    // Round-trip check rejects non-canonical base64.
    if (signature.toString('base64') !== mandate.signature) return false;
    return StellarSdk.Keypair.fromPublicKey(mandate.owner)
      .verify(mandatePayload(mandate), signature);
  } catch {
    return false;
  }
}

function signatureHash(mandate) {
  return mandate && typeof mandate.signature === 'string'
    ? sha256Hex(mandate.signature)
    : null;
}

/**
 * Approve a held payment: the owner reviews the exact payment that was
 * held and issues a new, higher-version signed mandate for it. The old
 * mandate is never edited in place.
 */
function approveHold({ mandate, payment, ownerKeypair, expiresAt, now = new Date() }) {
  if (!verifyMandateSignature(mandate)) {
    throw new Error('Cannot approve: existing mandate signature is missing or invalid.');
  }
  if (!ownerKeypair || ownerKeypair.publicKey() !== mandate.owner) {
    throw new Error('Cannot approve: approver is not the mandate owner.');
  }
  const decision = evaluatePayment(mandate, payment, now);
  if (decision.verdict !== 'HOLD') {
    throw new Error(`Cannot approve: payment verdict is ${decision.verdict}, not HOLD.`);
  }
  const version = (Number.isInteger(mandate.version) ? mandate.version : 1) + 1;
  const next = {
    id: `${mandate.id}-v${version}`,
    owner: mandate.owner,
    agent: payment.requestedBy,
    recipient: payment.recipient,
    asset: payment.asset,
    ...(mandate.token ? { token: mandate.token } : {}),
    maxAmount: payment.amount,
    intentHash: payment.intentHash,
    expiresAt: expiresAt || new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
    frozen: false,
    version,
    supersedes: mandate.id,
  };
  return signMandate(next, ownerKeypair);
}

module.exports = {
  unsignedMandate,
  mandatePayload,
  signMandate,
  verifyMandateSignature,
  signatureHash,
  approveHold,
};
