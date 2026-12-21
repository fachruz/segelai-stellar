'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { verifyMandateSignature } = require('./mandate');

/**
 * Persistent mandate registry (JSON file, atomic write via tmp + rename).
 *
 * Stores owner-signed mandates and consumed intent keys. An intent that
 * already produced an ALLOW payment is single-use: replaying the same
 * mandate + intent is rejected before any transaction is signed.
 * Scope note: this is a local file registry for the hackathon MVP, not a
 * Soroban contract or hosted service.
 */
class MandateRegistry {
  constructor(filePath) {
    if (!filePath) throw new TypeError('registry filePath is required');
    this.filePath = filePath;
    this.state = this.#load();
  }

  #load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return {
        mandates: parsed.mandates || {},
        consumed: parsed.consumed || {},
      };
    } catch (error) {
      if (error.code === 'ENOENT') return { mandates: {}, consumed: {} };
      throw error;
    }
  }

  #save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`);
    fs.renameSync(tmp, this.filePath);
  }

  register(mandate) {
    if (!verifyMandateSignature(mandate)) {
      throw new Error('Registry rejects mandates without a valid owner signature.');
    }
    this.state.mandates[mandate.id] = mandate;
    this.#save();
    return mandate;
  }

  get(mandateId) {
    return this.state.mandates[mandateId] || null;
  }

  static consumptionKey(mandateId, intentHash) {
    return `${mandateId}:${intentHash}`;
  }

  isConsumed(mandateId, intentHash) {
    return Boolean(this.state.consumed[MandateRegistry.consumptionKey(mandateId, intentHash)]);
  }

  /** Mark an intent consumed. Throws on replay. Returns the record. */
  consume(mandateId, intentHash, txHash = null) {
    const key = MandateRegistry.consumptionKey(mandateId, intentHash);
    if (this.state.consumed[key]) {
      const error = new Error('Replay rejected: this mandate intent was already used.');
      error.code = 'REPLAY';
      throw error;
    }
    const record = { mandateId, intentHash, txHash, consumedAt: new Date().toISOString() };
    this.state.consumed[key] = record;
    this.#save();
    return record;
  }

  /** Undo a consumption when the Stellar submission itself failed. */
  release(mandateId, intentHash) {
    const key = MandateRegistry.consumptionKey(mandateId, intentHash);
    if (this.state.consumed[key]) {
      delete this.state.consumed[key];
      this.#save();
    }
  }

  attachTxHash(mandateId, intentHash, txHash) {
    const key = MandateRegistry.consumptionKey(mandateId, intentHash);
    if (this.state.consumed[key]) {
      this.state.consumed[key].txHash = txHash;
      this.#save();
    }
  }
}

module.exports = { MandateRegistry };
