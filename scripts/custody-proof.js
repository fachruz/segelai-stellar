'use strict';

/**
 * Proof v5: Soroban custody + owner withdraw + paid-API agent, Stellar testnet.
 *
 * The owner funds the mandate-registry contract with native XLM through
 * its Stellar Asset Contract. The agent never holds mandate funds:
 * consume_and_pay validates the sealed mandate in the contract and
 * transfers SAC XLM from the contract to the mandate recipient.
 * Throwaway accounts only; secrets stay in process memory.
 *
 * Flow: deploy -> fund custody -> register mandate -> injected recipient
 * rejected (simulation + one landed failed tx) -> injected API invoice
 * HELD -> legit API purchase paid from custody -> replay rejected ->
 * owner withdraws leftover custody back to themselves.
 */
const fs = require('node:fs');
const path = require('node:path');
const StellarSdk = require('@stellar/stellar-sdk');
const { hashIntent } = require('../src/policy');
const { signMandate } = require('../src/mandate');
const { AuditChain } = require('../src/audit');
const {
  deployRegistry,
  registerMandateOnChain,
  checkPaymentOnChain,
  fundContractCustody,
  contractCustodyBalance,
  sacBalance,
  consumeAndPayOnChain,
  withdrawCustodyOnChain,
  submitRejectedConsumeAndPay,
  nativeSacId,
} = require('../src/soroban');
const { createPaidApiServer, listen, agentBuyData, verifyCustodyPayment } = require('../src/agent-api');

const WASM = path.join(
  __dirname, '..', 'contracts', 'mandate-registry',
  'target', 'wasm32v1-none', 'release', 'segelai_mandate_registry.wasm',
);

async function friendbot(publicKey) {
  const response = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) throw new Error(`Friendbot failed: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  if (!fs.existsSync(WASM)) {
    throw new Error(`Contract WASM not found at ${WASM}. Build it first: npm run contract:build`);
  }
  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const supplier = StellarSdk.Keypair.random();
  const attacker = StellarSdk.Keypair.random();

  console.log('Funding throwaway owner/agent/supplier on testnet...');
  await friendbot(owner.publicKey());
  await friendbot(agent.publicKey());
  await friendbot(supplier.publicKey());

  const asset = { code: 'XLM' };
  const intentHash = hashIntent({
    taskId: 'buy-market-data-001',
    service: 'market-data-api',
    invoiceId: 'INV-001',
    recipient: supplier.publicKey(),
    asset,
    maxAmount: '1.0000000',
  });
  const mandate = signMandate({
    id: 'mandate-custody-001',
    owner: owner.publicKey(),
    agent: agent.publicKey(),
    recipient: supplier.publicKey(),
    asset,
    token: nativeSacId(),
    maxAmount: '1.0000000',
    intentHash,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    frozen: false,
    version: 1,
  }, owner);

  console.log('Deploying custody mandate registry contract...');
  const deployed = await deployRegistry({ wasmPath: WASM, sourceKeypair: owner });
  console.log(`Contract: ${deployed.contractId}`);

  const funded = await fundContractCustody({
    contractId: deployed.contractId, amount: '5.0000000', ownerKeypair: owner,
  });
  console.log(`Custody funded with 5 XLM via SAC, tx ${funded.hash}`);

  const registered = await registerMandateOnChain({
    contractId: deployed.contractId, mandate, ownerKeypair: owner,
  });
  console.log(`Mandate registered on-chain, tx ${registered.hash}`);

  const audit = new AuditChain();
  const legitPayment = {
    mandateId: mandate.id,
    requestedBy: agent.publicKey(),
    recipient: supplier.publicKey(),
    asset,
    amount: '1.0000000',
    intentHash,
  };
  const injectedPayment = { ...legitPayment, recipient: attacker.publicKey() };

  const balancesBefore = {
    contractStroops: String(await contractCustodyBalance({
      contractId: deployed.contractId, mandateId: mandate.id, sourcePublicKey: agent.publicKey(),
    })),
    recipientStroops: String(await sacBalance({
      address: supplier.publicKey(), sourcePublicKey: agent.publicKey(),
    })),
    agentStroops: String(await sacBalance({
      address: agent.publicKey(), sourcePublicKey: agent.publicKey(),
    })),
    attackerStroops: '0',
  };
  console.log(`Balances before: ${JSON.stringify(balancesBefore)}`);

  // Injected recipient swap rejected by the contract (simulation).
  const injectedCheck = await checkPaymentOnChain({
    contractId: deployed.contractId,
    mandateId: mandate.id,
    payment: injectedPayment,
    sourcePublicKey: agent.publicKey(),
  });
  console.log(`Injected recipient -> contract check ok=${injectedCheck.ok} rule=${injectedCheck.rule}`);
  audit.append({
    mandateId: mandate.id, verdict: 'HOLD', rules: [injectedCheck.rule],
    recipient: attacker.publicKey(), amount: legitPayment.amount, asset: 'XLM', intentHash,
  });

  // One rejected consume_and_pay actually submitted and failed on-chain.
  let failedReject = null;
  try {
    failedReject = await submitRejectedConsumeAndPay({
      contractId: deployed.contractId,
      mandateId: mandate.id,
      payment: injectedPayment,
      legitPayment,
      agentKeypair: agent,
    });
    console.log(`Rejected consume_and_pay landed: tx ${failedReject.hash} status ${failedReject.status}`);
  } catch (error) {
    console.log(`Failed-tx evidence attempt did not land: ${error.message}`);
    failedReject = { hash: null, status: null, error: error.message };
  }
  const stillAllow = await checkPaymentOnChain({
    contractId: deployed.contractId,
    mandateId: mandate.id,
    payment: legitPayment,
    sourcePublicKey: agent.publicKey(),
  });
  console.log(`Mandate still usable after rejection: ok=${stillAllow.ok}`);

  const invoice = {
    invoiceId: 'INV-001',
    recipient: supplier.publicKey(),
    asset,
    amount: '1.0000000',
    intentHash,
  };
  const sealCheckOnly = async (payment) => {
    const checked = await checkPaymentOnChain({
      contractId: deployed.contractId, mandateId: mandate.id, payment,
      sourcePublicKey: agent.publicKey(),
    });
    return checked.ok ? { ok: true } : { ok: false, rule: checked.rule };
  };

  // Injected API invoice HELD before the legit purchase.
  const evilApi = createPaidApiServer({
    invoice: { ...invoice, recipient: attacker.publicKey() },
    data: { symbol: 'XLM', price: 'testnet-demo' },
    verifyPayment: async () => false,
  });
  const evilPort = await listen(evilApi);
  let injectedPurchase;
  try {
    injectedPurchase = await agentBuyData({
      url: `http://127.0.0.1:${evilPort}/data`,
      mandateId: mandate.id,
      agentPublicKey: agent.publicKey(),
      sealCheck: sealCheckOnly,
      pay: async () => { throw new Error('pay must not be called for a held invoice'); },
    });
  } finally {
    evilApi.close();
  }
  console.log(`Injected invoice -> ${injectedPurchase.verdict} (${injectedPurchase.rule}), data bought: ${injectedPurchase.data !== null}`);

  // Legit purchase paid from contract custody.
  let consumeAndPayTx = null;
  const api = createPaidApiServer({
    invoice,
    data: { symbol: 'XLM', price: 'testnet-demo' },
    verifyPayment: async (txHash, inv) => {
      const ok = await verifyCustodyPayment(txHash, inv, { contractId: deployed.contractId });
      if (!ok) {
        const fx = await (await fetch(`https://horizon-testnet.stellar.org/transactions/${txHash}/effects?limit=100`)).json();
        console.log('custody verify failed, effects:', JSON.stringify(fx._embedded.records, null, 2));
      }
      return ok;
    },
  });
  const port = await listen(api);
  let purchase;
  try {
    purchase = await agentBuyData({
      url: `http://127.0.0.1:${port}/data`,
      mandateId: mandate.id,
      agentPublicKey: agent.publicKey(),
      sealCheck: sealCheckOnly,
      pay: async (payment) => {
        const paid = await consumeAndPayOnChain({
          contractId: deployed.contractId, mandateId: mandate.id, payment,
          agentKeypair: agent,
        });
        consumeAndPayTx = paid.hash;
        return paid.hash;
      },
    });
  } finally {
    api.close();
  }
  console.log(`Agent purchase -> ${purchase.verdict}, custody payment tx ${purchase.txHash}`);
  audit.append({
    mandateId: mandate.id, verdict: 'ALLOW', rules: [],
    recipient: supplier.publicKey(), amount: legitPayment.amount, asset: 'XLM',
    intentHash, txHash: purchase.txHash,
  });

  const balancesAfter = {
    contractStroops: String(await contractCustodyBalance({
      contractId: deployed.contractId, mandateId: mandate.id, sourcePublicKey: agent.publicKey(),
    })),
    recipientStroops: String(await sacBalance({
      address: supplier.publicKey(), sourcePublicKey: agent.publicKey(),
    })),
    agentStroops: String(await sacBalance({
      address: agent.publicKey(), sourcePublicKey: agent.publicKey(),
    })),
  };
  console.log(`Balances after: ${JSON.stringify(balancesAfter)}`);

  // Replay rejected by the contract.
  const replayCheck = await checkPaymentOnChain({
    contractId: deployed.contractId,
    mandateId: mandate.id,
    payment: legitPayment,
    sourcePublicKey: agent.publicKey(),
  });
  console.log(`Replay -> contract check ok=${replayCheck.ok} rule=${replayCheck.rule}`);
  audit.append({
    mandateId: mandate.id, verdict: 'BLOCK', rules: [replayCheck.rule],
    recipient: supplier.publicKey(), amount: legitPayment.amount, asset: 'XLM', intentHash,
  });

  // Owner withdraws the leftover custody (5 funded - 1 paid = 4 XLM).
  const ownerBeforeWithdraw = String(await sacBalance({
    address: owner.publicKey(), sourcePublicKey: agent.publicKey(),
  }));
  const withdrawn = await withdrawCustodyOnChain({
    contractId: deployed.contractId, mandateId: mandate.id,
    amount: '4.0000000', ownerKeypair: owner,
  });
  console.log(`Owner withdrew leftover custody 4 XLM, tx ${withdrawn.hash}`);
  const balancesFinal = {
    contractStroops: String(await contractCustodyBalance({
      contractId: deployed.contractId, mandateId: mandate.id, sourcePublicKey: agent.publicKey(),
    })),
    recipientStroops: String(await sacBalance({
      address: supplier.publicKey(), sourcePublicKey: agent.publicKey(),
    })),
    ownerStroops: String(await sacBalance({
      address: owner.publicKey(), sourcePublicKey: agent.publicKey(),
    })),
  };
  console.log(`Balances final: ${JSON.stringify(balancesFinal)}`);
  const withdrawTx = await (await fetch(
    `https://horizon-testnet.stellar.org/transactions/${withdrawn.hash}`,
  )).json();

  const evidence = {
    network: 'Stellar testnet',
    generatedAt: new Date().toISOString(),
    mandate,
    intentHash,
    owner: owner.publicKey(),
    agent: agent.publicKey(),
    supplier: supplier.publicKey(),
    attacker: attacker.publicKey(),
    custody: {
      tokenSacId: nativeSacId(),
      fundedAmount: '5.0000000',
      fundTxHash: funded.hash,
      balancesBefore,
      balancesAfter,
      recipientDeltaStroops: String(
        BigInt(balancesAfter.recipientStroops) - BigInt(balancesBefore.recipientStroops),
      ),
      contractDeltaStroops: String(
        BigInt(balancesAfter.contractStroops) - BigInt(balancesBefore.contractStroops),
      ),
      withdraw: {
        amount: '4.0000000',
        txHash: withdrawn.hash,
        explorer: `https://stellar.expert/explorer/testnet/tx/${withdrawn.hash}`,
        ownerStroopsBefore: ownerBeforeWithdraw,
        balancesFinal,
        contractDeltaStroops: String(
          BigInt(balancesFinal.contractStroops) - BigInt(balancesAfter.contractStroops),
        ),
        ownerDeltaStroops: String(
          BigInt(balancesFinal.ownerStroops) - BigInt(ownerBeforeWithdraw),
        ),
        feeChargedStroops: String(withdrawTx.fee_charged),
      },
    },
    contract: {
      id: deployed.contractId,
      explorer: `https://stellar.expert/explorer/testnet/contract/${deployed.contractId}`,
      uploadTxHash: deployed.uploadTxHash,
      deployTxHash: deployed.deployTxHash,
      registerTxHash: registered.hash,
      consumeTxHash: consumeAndPayTx,
      consumeAndPayTxHash: consumeAndPayTx,
      withdrawTxHash: withdrawn.hash,
      failedRejectTxHash: failedReject.hash,
      failedRejectStatus: failedReject.status,
      injectedCheck: { ok: injectedCheck.ok, rule: injectedCheck.rule, transactionBuilt: false },
      replayCheck: { ok: replayCheck.ok, rule: replayCheck.rule, transactionBuilt: false },
    },
    held: { verdict: 'HOLD', rules: [injectedCheck.rule], transactionBuilt: false },
    allowed: {
      verdict: purchase.verdict,
      amount: legitPayment.amount,
      asset: 'XLM',
      txHash: purchase.txHash,
      explorer: `https://stellar.expert/explorer/testnet/tx/${purchase.txHash}`,
      paidFromContractCustody: true,
    },
    agentApi: {
      legit: { verdict: purchase.verdict, dataReceived: purchase.data !== null },
      injected: {
        verdict: injectedPurchase.verdict,
        rule: injectedPurchase.rule,
        dataReceived: injectedPurchase.data !== null,
        paymentBuilt: injectedPurchase.txHash !== null,
      },
    },
    replay: { verdict: 'BLOCK', rules: [replayCheck.rule], transactionBuilt: false },
    auditChainValid: audit.verify(),
    audit: audit.records,
  };
  const out = path.join(__dirname, '..', 'evidence', 'testnet-proof-v5.json');
  fs.writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`Evidence written to evidence/testnet-proof-v5.json; audit valid: ${evidence.auditChainValid}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
