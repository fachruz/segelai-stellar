'use strict';

const { canonical, sha256Hex } = require('./policy');

const GENESIS = '0'.repeat(64);

/** Append-only, tamper-evident audit chain for ALLOW/HOLD/BLOCK decisions. */
class AuditChain {
  constructor(records = []) {
    this.records = records.map((record) => ({ ...record }));
  }

  append(event) {
    const previousHash = this.records.length
      ? this.records[this.records.length - 1].hash
      : GENESIS;
    const body = {
      index: this.records.length,
      at: event.at || new Date().toISOString(),
      mandateId: event.mandateId || null,
      verdict: event.verdict,
      rules: [...(event.rules || [])],
      recipient: event.recipient || null,
      amount: event.amount || null,
      asset: event.asset || null,
      intentHash: event.intentHash || null,
      txHash: event.txHash || null,
      owner: event.owner || null,
      mandateVersion: event.mandateVersion || null,
      signatureHash: event.signatureHash || null,
      previousHash,
    };
    const record = { ...body, hash: sha256Hex(canonical(body)) };
    this.records.push(record);
    return record;
  }

  verify() {
    let previousHash = GENESIS;
    for (let i = 0; i < this.records.length; i += 1) {
      const { hash, ...body } = this.records[i];
      if (body.index !== i || body.previousHash !== previousHash) return false;
      if (sha256Hex(canonical(body)) !== hash) return false;
      previousHash = hash;
    }
    return true;
  }
}

module.exports = { AuditChain, GENESIS };
