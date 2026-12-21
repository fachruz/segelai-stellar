'use strict';

const crypto = require('node:crypto');

/**
 * SegelAI Stellar policy core.
 *
 * Deterministic and I/O-free. It reads structured payment fields only.
 * Free text from an agent, invoice, web page, or prompt is deliberately
 * ignored, so injected instructions cannot change the verdict.
 *
 * A mandate is the owner's sealed instruction:
 * {
 *   id, owner, agent, recipient,
 *   asset: { code, issuer? },
 *   maxAmount: "1.0000000",
 *   intentHash: "<64 hex chars>",
 *   expiresAt: "<ISO timestamp>",
 *   frozen: false,
 *   version: 1
 * }
 *
 * A payment intent is what the agent asks to execute:
 * {
 *   mandateId, requestedBy, recipient,
 *   asset: { code, issuer? }, amount: "1.0000000",
 *   intentHash: "<64 hex chars>"
 * }
 */

const RULES = Object.freeze({
  FREEZE: 'FREEZE',
  UNKNOWN_MANDATE: 'UNKNOWN_MANDATE',
  AGENT_MISMATCH: 'AGENT_MISMATCH',
  RECIPIENT_CHANGED: 'RECIPIENT_CHANGED',
  ASSET_CHANGED: 'ASSET_CHANGED',
  AMOUNT_EXCEEDS_MANDATE: 'AMOUNT_EXCEEDS_MANDATE',
  INTENT_CHANGED: 'INTENT_CHANGED',
  MANDATE_EXPIRED: 'MANDATE_EXPIRED',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  UNSIGNED_MANDATE: 'UNSIGNED_MANDATE',
  INVALID_SIGNATURE: 'INVALID_SIGNATURE',
  REPLAY: 'REPLAY',
  MALFORMED_PAYMENT: 'MALFORMED_PAYMENT',
});

const BLOCK_RULES = new Set([RULES.FREEZE, RULES.UNKNOWN_MANDATE, RULES.UNSIGNED_MANDATE, RULES.INVALID_SIGNATURE, RULES.REPLAY, RULES.MALFORMED_PAYMENT]);

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function sha256Hex(value) {
  const input = typeof value === 'string' ? value : canonical(value);
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Hash the business intent an owner approved, e.g. an invoice or API task. */
function hashIntent(intent) {
  if (!intent || typeof intent !== 'object') throw new TypeError('intent must be an object');
  return sha256Hex({
    taskId: String(intent.taskId || ''),
    service: String(intent.service || ''),
    invoiceId: String(intent.invoiceId || ''),
    recipient: String(intent.recipient || ''),
    asset: normalizeAsset(intent.asset),
    maxAmount: String(intent.maxAmount || ''),
  });
}

function normalizeAsset(asset) {
  if (!asset || typeof asset !== 'object') return { code: '', issuer: '' };
  return {
    code: String(asset.code || '').toUpperCase(),
    issuer: asset.issuer ? String(asset.issuer) : '',
  };
}

function sameAsset(a, b) {
  const left = normalizeAsset(a);
  const right = normalizeAsset(b);
  return left.code === right.code && left.issuer === right.issuer;
}

/** Parse a Stellar decimal amount into stroops (7 decimal places). */
function parseAmountToStroops(amount) {
  if (typeof amount !== 'string' || !/^\d+(\.\d{1,7})?$/.test(amount)) return null;
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'));
}

function evaluatePayment(mandate, payment, now = new Date()) {
  const violations = [];
  const add = (rule, message) => violations.push({ rule, message });

  if (!payment || typeof payment !== 'object' || Array.isArray(payment)) {
    add(RULES.MALFORMED_PAYMENT, 'Payment request is missing or malformed.');
    return finish(violations);
  }

  if (!mandate || typeof mandate !== 'object' || mandate.id !== payment.mandateId) {
    add(RULES.UNKNOWN_MANDATE, 'No sealed mandate matches this payment.');
    return finish(violations);
  }

  if (mandate.frozen === true) {
    add(RULES.FREEZE, 'Owner freeze is active: agent payments are blocked.');
  }
  if (payment.requestedBy !== mandate.agent) {
    add(RULES.AGENT_MISMATCH, 'Requesting agent is not the agent named in the mandate.');
  }
  if (payment.recipient !== mandate.recipient) {
    add(RULES.RECIPIENT_CHANGED, 'Recipient differs from the sealed mandate.');
  }
  if (!sameAsset(payment.asset, mandate.asset)) {
    add(RULES.ASSET_CHANGED, 'Asset differs from the sealed mandate.');
  }
  if (payment.intentHash !== mandate.intentHash) {
    add(RULES.INTENT_CHANGED, 'Payment is not bound to the approved invoice/task intent.');
  }

  const amount = parseAmountToStroops(payment.amount);
  const maxAmount = parseAmountToStroops(mandate.maxAmount);
  if (amount === null || maxAmount === null || amount <= 0n) {
    add(RULES.INVALID_AMOUNT, 'Amount is not a valid positive Stellar amount.');
  } else if (amount > maxAmount) {
    add(RULES.AMOUNT_EXCEEDS_MANDATE, 'Amount exceeds the sealed mandate ceiling.');
  }

  const expiry = Date.parse(mandate.expiresAt || '');
  if (!Number.isFinite(expiry) || now.getTime() > expiry) {
    add(RULES.MANDATE_EXPIRED, 'Mandate is expired or has no valid expiry.');
  }

  return finish(violations);
}

function finish(violations) {
  const verdict = violations.some((v) => BLOCK_RULES.has(v.rule))
    ? 'BLOCK'
    : violations.length > 0 ? 'HOLD' : 'ALLOW';
  return { verdict, violations };
}

module.exports = {
  RULES,
  canonical,
  sha256Hex,
  hashIntent,
  normalizeAsset,
  parseAmountToStroops,
  evaluatePayment,
};
