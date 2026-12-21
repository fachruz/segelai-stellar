'use strict';

/**
 * Soroban custody mandate-registry adapter (Stellar testnet).
 *
 * The owner funds the registry contract with native XLM through its
 * Stellar Asset Contract. The agent never holds mandate funds:
 * consume_and_pay validates the sealed mandate in the contract, marks
 * the intent used, and transfers SAC XLM from the contract to the
 * recipient written in the mandate. Mismatches and replay are rejected
 * by the contract itself, atomically.
 */
const fs = require('node:fs');
const crypto = require('node:crypto');
const StellarSdk = require('@stellar/stellar-sdk');
const { parseAmountToStroops } = require('./policy');

const TESTNET_RPC = 'https://soroban-testnet.stellar.org';

const CONTRACT_ERRORS = Object.freeze({
  1: 'UNKNOWN_MANDATE',
  2: 'FREEZE',
  3: 'AGENT_MISMATCH',
  4: 'RECIPIENT_CHANGED',
  5: 'ASSET_CHANGED',
  6: 'AMOUNT_EXCEEDS_MANDATE',
  7: 'INTENT_CHANGED',
  8: 'MANDATE_EXPIRED',
  9: 'REPLAY',
  10: 'UNAUTHORIZED',
  11: 'VERSION_NOT_HIGHER',
  12: 'INVALID_AMOUNT',
  13: 'INSUFFICIENT_CONTRACT_BALANCE',
});

function rpcServer(rpcUrl = TESTNET_RPC) {
  return new StellarSdk.rpc.Server(rpcUrl);
}

const addr = (publicKey) => StellarSdk.nativeToScVal(publicKey, { type: 'address' });
const str = (value) => StellarSdk.nativeToScVal(String(value), { type: 'string' });
const i128 = (value) => StellarSdk.nativeToScVal(BigInt(value), { type: 'i128' });
const u64 = (value) => StellarSdk.nativeToScVal(BigInt(value), { type: 'u64' });
const u32 = (value) => StellarSdk.nativeToScVal(Number(value), { type: 'u32' });
const bytes32 = (hex) => StellarSdk.nativeToScVal(Buffer.from(hex, 'hex'), { type: 'bytes' });
const optAddr = (publicKey) => (publicKey
  ? StellarSdk.nativeToScVal(publicKey, { type: 'address' })
  : StellarSdk.xdr.ScVal.scvVoid());

function contractErrorName(errorText) {
  const match = /Error\(Contract, #(\d+)\)/.exec(String(errorText || ''));
  return match ? (CONTRACT_ERRORS[Number(match[1])] || `CONTRACT_ERROR_${match[1]}`) : null;
}

async function buildTx(server, sourcePublicKey, operations) {
  const account = await server.getAccount(sourcePublicKey);
  const builder = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  });
  for (const op of operations) builder.addOperation(op);
  return builder.setTimeout(180).build();
}

async function simulate(server, tx) {
  const sim = await server.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, error: sim.error, rule: contractErrorName(sim.error), sim };
  }
  return {
    ok: true,
    sim,
    result: sim.result && sim.result.retval
      ? StellarSdk.scValToNative(sim.result.retval)
      : null,
  };
}

async function submitAndWait(server, tx, sourceKeypair) {
  tx.sign(sourceKeypair);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    throw new Error(`Soroban send failed: ${JSON.stringify(sent.errorResult || sent)}`);
  }
  let got = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && got.status === 'NOT_FOUND'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    got = await server.getTransaction(sent.hash);
  }
  return { hash: sent.hash, status: got.status, got };
}

/** Simulate a contract call without submitting. Rejections stay off-chain. */
async function simulateCall({ contractId, method, args, sourcePublicKey, rpcUrl }) {
  const server = rpcServer(rpcUrl);
  const contract = new StellarSdk.Contract(contractId);
  const tx = await buildTx(server, sourcePublicKey, [contract.call(method, ...args)]);
  return simulate(server, tx);
}

/** Invoke a contract method: simulate, assemble, sign, submit, wait. */
async function invokeContract({ contractId, method, args, sourceKeypair, rpcUrl }) {
  const server = rpcServer(rpcUrl);
  const contract = new StellarSdk.Contract(contractId);
  const tx = await buildTx(server, sourceKeypair.publicKey(), [contract.call(method, ...args)]);
  const checked = await simulate(server, tx);
  if (!checked.ok) {
    const error = new Error(`SegelAI contract rejected ${method}: ${checked.rule || checked.error}`);
    error.rule = checked.rule;
    error.simulationError = checked.error;
    throw error;
  }
  const assembled = StellarSdk.rpc.assembleTransaction(tx, checked.sim).build();
  const { hash, status, got } = await submitAndWait(server, assembled, sourceKeypair);
  if (status !== 'SUCCESS') {
    throw new Error(`Soroban invoke ${method} landed with status ${status} (tx ${hash})`);
  }
  return {
    hash,
    status,
    result: got.returnValue ? StellarSdk.scValToNative(got.returnValue) : checked.result,
  };
}

/** Upload WASM and create the registry contract on testnet. */
async function deployRegistry({ wasmPath, sourceKeypair, rpcUrl }) {
  const server = rpcServer(rpcUrl);
  const wasm = fs.readFileSync(wasmPath);

  const uploadTx = await buildTx(server, sourceKeypair.publicKey(), [
    StellarSdk.Operation.uploadContractWasm({ wasm }),
  ]);
  const uploadSim = await simulate(server, uploadTx);
  if (!uploadSim.ok) throw new Error(`WASM upload simulation failed: ${uploadSim.error}`);
  const uploadAssembled = StellarSdk.rpc.assembleTransaction(uploadTx, uploadSim.sim).build();
  const upload = await submitAndWait(server, uploadAssembled, sourceKeypair);
  if (upload.status !== 'SUCCESS') throw new Error(`WASM upload status ${upload.status}`);
  const wasmHash = upload.got.returnValue
    ? StellarSdk.scValToNative(upload.got.returnValue)
    : uploadSim.result;

  const salt = crypto.randomBytes(32);
  const createTx = await buildTx(server, sourceKeypair.publicKey(), [
    StellarSdk.Operation.createCustomContract({
      address: StellarSdk.Address.fromString(sourceKeypair.publicKey()),
      wasmHash: Buffer.isBuffer(wasmHash) ? wasmHash : Buffer.from(wasmHash),
      salt,
    }),
  ]);
  const createSim = await simulate(server, createTx);
  if (!createSim.ok) throw new Error(`Contract create simulation failed: ${createSim.error}`);
  const createAssembled = StellarSdk.rpc.assembleTransaction(createTx, createSim.sim).build();
  const created = await submitAndWait(server, createAssembled, sourceKeypair);
  if (created.status !== 'SUCCESS') throw new Error(`Contract create status ${created.status}`);
  const contractId = created.got.returnValue
    ? StellarSdk.scValToNative(created.got.returnValue)
    : createSim.result;
  return { contractId, uploadTxHash: upload.hash, deployTxHash: created.hash };
}

function nativeSacId() {
  return StellarSdk.Asset.native().contractId(StellarSdk.Networks.TESTNET);
}

function mandateArgs(mandate) {
  return [
    str(mandate.id),
    addr(mandate.owner),
    addr(mandate.agent),
    addr(mandate.recipient),
    str(mandate.asset.code),
    optAddr(mandate.asset.issuer || null),
    addr(mandate.token || nativeSacId()),
    i128(parseAmountToStroops(mandate.maxAmount)),
    bytes32(mandate.intentHash),
    u64(Math.floor(Date.parse(mandate.expiresAt) / 1000)),
    u32(mandate.version || 1),
  ];
}

function paymentArgs(mandateId, payment) {
  return [
    str(mandateId),
    addr(payment.requestedBy),
    addr(payment.recipient),
    str(payment.asset.code),
    optAddr(payment.asset.issuer || null),
    i128(parseAmountToStroops(payment.amount)),
    bytes32(payment.intentHash),
  ];
}

async function registerMandateOnChain({ contractId, mandate, ownerKeypair, rpcUrl }) {
  return invokeContract({
    contractId, method: 'register', args: mandateArgs(mandate),
    sourceKeypair: ownerKeypair, rpcUrl,
  });
}

async function checkPaymentOnChain({ contractId, mandateId, payment, sourcePublicKey, rpcUrl }) {
  return simulateCall({
    contractId, method: 'check', args: paymentArgs(mandateId, payment),
    sourcePublicKey, rpcUrl,
  });
}

async function consumePaymentOnChain({ contractId, mandateId, payment, agentKeypair, rpcUrl }) {
  return invokeContract({
    contractId, method: 'consume', args: paymentArgs(mandateId, payment),
    sourceKeypair: agentKeypair, rpcUrl,
  });
}

async function fundContractCustody({ contractId, amount, ownerKeypair, rpcUrl }) {
  return invokeContract({
    contractId: nativeSacId(),
    method: 'transfer',
    args: [
      addr(ownerKeypair.publicKey()),
      addr(contractId),
      i128(parseAmountToStroops(amount)),
    ],
    sourceKeypair: ownerKeypair,
    rpcUrl,
  });
}

async function contractCustodyBalance({ contractId, mandateId, sourcePublicKey, rpcUrl }) {
  const checked = await simulateCall({
    contractId, method: 'balance', args: [str(mandateId)], sourcePublicKey, rpcUrl,
  });
  if (!checked.ok) throw new Error(`balance check failed: ${checked.error}`);
  return checked.result;
}

async function sacBalance({ address, sourcePublicKey, rpcUrl }) {
  const checked = await simulateCall({
    contractId: nativeSacId(), method: 'balance', args: [addr(address)],
    sourcePublicKey, rpcUrl,
  });
  if (!checked.ok) throw new Error(`SAC balance check failed: ${checked.error}`);
  return checked.result;
}

async function consumeAndPayOnChain({ contractId, mandateId, payment, agentKeypair, rpcUrl }) {
  return invokeContract({
    contractId, method: 'consume_and_pay', args: paymentArgs(mandateId, payment),
    sourceKeypair: agentKeypair, rpcUrl,
  });
}

/**
 * Submit a consume_and_pay that the contract will reject, as on-chain
 * evidence. Simulation alone never lands; to land a failing tx we reuse
 * the footprint/resource data from a successful simulation of the same
 * call shape, then submit the mismatched call signed by the agent.
 * Returns the landed hash and its Horizon status (expected: failed).
 */
async function submitRejectedConsumeAndPay({ contractId, mandateId, payment, legitPayment, agentKeypair, rpcUrl }) {
  const server = rpcServer(rpcUrl);
  const contract = new StellarSdk.Contract(contractId);
  const legitTx = await buildTx(server, agentKeypair.publicKey(), [
    contract.call('consume_and_pay', ...paymentArgs(mandateId, legitPayment)),
  ]);
  const legitSim = await simulate(server, legitTx);
  if (!legitSim.ok) throw new Error(`legit simulation failed: ${legitSim.error}`);
  const assembled = StellarSdk.rpc.assembleTransaction(legitTx, legitSim.sim).build();

  const badTx = await buildTx(server, agentKeypair.publicKey(), [
    contract.call('consume_and_pay', ...paymentArgs(mandateId, payment)),
  ]);
  // Copy Soroban resource data + auth from the assembled legit tx.
  const badEnvelope = badTx.toEnvelope();
  const legitEnvelope = assembled.toEnvelope();
  const badOp = badEnvelope.v1.tx.operations[0];
  const legitOp = legitEnvelope.v1.tx.operations[0];
  badOp.body.invokeHostFunctionOp.auth = legitOp.body.invokeHostFunctionOp.auth;
  badEnvelope.v1.tx.ext = legitEnvelope.v1.tx.ext;
  badEnvelope.v1.tx.fee = legitEnvelope.v1.tx.fee;
  const signed = new StellarSdk.Transaction(badEnvelope.toXDR('base64'), StellarSdk.Networks.TESTNET);
  const { hash, status } = await submitAndWait(server, signed, agentKeypair);
  return { hash, status };
}

/** Owner withdraws leftover custody back to themselves (destination forced
 * to the mandate owner in the contract; no caller-supplied destination). */
async function withdrawCustodyOnChain({ contractId, mandateId, amount, ownerKeypair, rpcUrl }) {
  return invokeContract({
    contractId,
    method: 'withdraw',
    args: [str(mandateId), addr(ownerKeypair.publicKey()), i128(parseAmountToStroops(amount))],
    sourceKeypair: ownerKeypair,
    rpcUrl,
  });
}

async function freezeMandateOnChain({ contractId, mandateId, ownerKeypair, frozen = true, rpcUrl }) {
  return invokeContract({
    contractId,
    method: frozen ? 'freeze' : 'unfreeze',
    args: [str(mandateId), addr(ownerKeypair.publicKey())],
    sourceKeypair: ownerKeypair,
    rpcUrl,
  });
}

module.exports = {
  TESTNET_RPC,
  CONTRACT_ERRORS,
  contractErrorName,
  deployRegistry,
  registerMandateOnChain,
  checkPaymentOnChain,
  consumePaymentOnChain,
  nativeSacId,
  fundContractCustody,
  contractCustodyBalance,
  sacBalance,
  consumeAndPayOnChain,
  withdrawCustodyOnChain,
  submitRejectedConsumeAndPay,
  freezeMandateOnChain,
  simulateCall,
  invokeContract,
};
