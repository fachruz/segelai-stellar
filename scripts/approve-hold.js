'use strict';

/**
 * Approve a held payment from the CLI.
 *
 * Usage:
 *   SEGEL_OWNER_SECRET=S... node scripts/approve-hold.js mandate.json payment.json
 *
 * Reads the signed mandate and the held payment as JSON files, prints the
 * new owner-signed mandate (version + 1) as JSON. The owner secret comes
 * from the environment and is never printed or saved.
 */
const fs = require('node:fs');
const StellarSdk = require('@stellar/stellar-sdk');
const { approveHold } = require('../src/mandate');

function main() {
  const [mandatePath, paymentPath] = process.argv.slice(2);
  if (!mandatePath || !paymentPath) {
    console.error('Usage: SEGEL_OWNER_SECRET=S... node scripts/approve-hold.js mandate.json payment.json');
    process.exitCode = 1;
    return;
  }
  const secret = process.env.SEGEL_OWNER_SECRET;
  if (!secret) {
    console.error('SEGEL_OWNER_SECRET environment variable is required (never pass it as an argument).');
    process.exitCode = 1;
    return;
  }
  const mandate = JSON.parse(fs.readFileSync(mandatePath, 'utf8'));
  const payment = JSON.parse(fs.readFileSync(paymentPath, 'utf8'));
  const ownerKeypair = StellarSdk.Keypair.fromSecret(secret);
  const approved = approveHold({ mandate, payment, ownerKeypair });
  console.log(JSON.stringify(approved, null, 2));
}

main();
