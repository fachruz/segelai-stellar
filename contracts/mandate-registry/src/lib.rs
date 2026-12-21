#![no_std]

//! SegelAI custody mandate registry on Soroban.
//!
//! The owner seals a payment mandate on-chain and funds this contract
//! with native XLM through its Stellar Asset Contract. The agent never
//! holds the mandate funds: `consume_and_pay` validates every structured
//! field against the sealed mandate, marks the intent used, and transfers
//! SAC XLM from this contract to the recipient written in the mandate —
//! never to a recipient supplied by the caller. Recipient swaps, intent
//! swaps, ceiling breaches, expiry, freeze, insufficient contract
//! balance, and replay are rejected atomically by the contract. The owner
//! can withdraw leftover custody back to themselves (`withdraw`, owner-auth
//! only, destination forced to the mandate owner), so custody funds are
//! never locked in the contract. The owner is sovereign over their own
//! funds: withdrawing custody that an active mandate still needs makes a
//! later `consume_and_pay` fail with `InsufficientBalance` instead of
//! paying — the seal never pays from funds that are not there.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, BytesN,
    Env, MuxedAddress, String, Symbol,
};

#[derive(Clone)]
#[contracttype]
pub struct Mandate {
    pub owner: Address,
    pub agent: Address,
    pub recipient: Address,
    pub asset_code: String,
    pub asset_issuer: Option<Address>,
    pub token: Address,
    pub max_amount: i128,
    pub intent_hash: BytesN<32>,
    pub expires_at: u64,
    pub version: u32,
    pub frozen: bool,
    pub consumed: bool,
}

#[derive(Clone)]
#[contracttype]
enum DataKey {
    Mandate(String),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    Frozen = 2,
    AgentMismatch = 3,
    RecipientMismatch = 4,
    AssetMismatch = 5,
    AmountExceeds = 6,
    IntentMismatch = 7,
    Expired = 8,
    Replay = 9,
    Unauthorized = 10,
    VersionNotHigher = 11,
    InvalidAmount = 12,
    InsufficientBalance = 13,
}

#[contract]
pub struct MandateRegistry;

#[contractimpl]
impl MandateRegistry {
    /// Register a new mandate, or approve a higher version of an existing
    /// one. Only the owner can register; replacing a mandate requires the
    /// same owner and a strictly higher version, and resets consumption.
    #[allow(clippy::too_many_arguments)]
    pub fn register(
        env: Env,
        mandate_id: String,
        owner: Address,
        agent: Address,
        recipient: Address,
        asset_code: String,
        asset_issuer: Option<Address>,
        token: Address,
        max_amount: i128,
        intent_hash: BytesN<32>,
        expires_at: u64,
        version: u32,
    ) -> Result<Symbol, Error> {
        owner.require_auth();
        if max_amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let key = DataKey::Mandate(mandate_id.clone());
        if let Some(existing) = env.storage().persistent().get::<_, Mandate>(&key) {
            if existing.owner != owner {
                return Err(Error::Unauthorized);
            }
            if version <= existing.version {
                return Err(Error::VersionNotHigher);
            }
        }
        let mandate = Mandate {
            owner,
            agent,
            recipient,
            asset_code,
            asset_issuer,
            token,
            max_amount,
            intent_hash,
            expires_at,
            version,
            frozen: false,
            consumed: false,
        };
        env.storage().persistent().set(&key, &mandate);
        env.events()
            .publish((symbol_short!("register"), mandate_id), version);
        Ok(symbol_short!("SEALED"))
    }

    pub fn freeze(env: Env, mandate_id: String, owner: Address) -> Result<Symbol, Error> {
        Self::set_frozen(env, mandate_id, owner, true)
    }

    pub fn unfreeze(env: Env, mandate_id: String, owner: Address) -> Result<Symbol, Error> {
        Self::set_frozen(env, mandate_id, owner, false)
    }

    fn set_frozen(
        env: Env,
        mandate_id: String,
        owner: Address,
        frozen: bool,
    ) -> Result<Symbol, Error> {
        owner.require_auth();
        let key = DataKey::Mandate(mandate_id.clone());
        let mut mandate: Mandate = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::NotFound)?;
        if mandate.owner != owner {
            return Err(Error::Unauthorized);
        }
        mandate.frozen = frozen;
        env.storage().persistent().set(&key, &mandate);
        env.events()
            .publish((symbol_short!("freeze"), mandate_id), frozen);
        Ok(if frozen {
            symbol_short!("FROZEN")
        } else {
            symbol_short!("ACTIVE")
        })
    }

    pub fn get(env: Env, mandate_id: String) -> Option<Mandate> {
        env.storage()
            .persistent()
            .get(&DataKey::Mandate(mandate_id))
    }

    /// Read-only verdict check. Returns ALLOW only when every field
    /// matches the sealed mandate and the intent is unused.
    #[allow(clippy::too_many_arguments)]
    pub fn check(
        env: Env,
        mandate_id: String,
        agent: Address,
        recipient: Address,
        asset_code: String,
        asset_issuer: Option<Address>,
        amount: i128,
        intent_hash: BytesN<32>,
    ) -> Result<Symbol, Error> {
        let mandate = Self::load(&env, &mandate_id)?;
        Self::validate(&env, &mandate, &agent, &recipient, &asset_code, &asset_issuer, amount, &intent_hash)?;
        Ok(symbol_short!("ALLOW"))
    }

    /// Consume the sealed intent exactly once. The agent must authorize;
    /// any mismatch is rejected and nothing is marked consumed.
    #[allow(clippy::too_many_arguments)]
    pub fn consume(
        env: Env,
        mandate_id: String,
        agent: Address,
        recipient: Address,
        asset_code: String,
        asset_issuer: Option<Address>,
        amount: i128,
        intent_hash: BytesN<32>,
    ) -> Result<Symbol, Error> {
        agent.require_auth();
        let key = DataKey::Mandate(mandate_id.clone());
        let mut mandate = Self::load(&env, &mandate_id)?;
        Self::validate(&env, &mandate, &agent, &recipient, &asset_code, &asset_issuer, amount, &intent_hash)?;
        mandate.consumed = true;
        env.storage().persistent().set(&key, &mandate);
        env.events()
            .publish((symbol_short!("consume"), mandate_id), amount);
        Ok(symbol_short!("ALLOW"))
    }

    /// Contract SAC balance available for custody payments.
    pub fn balance(env: Env, mandate_id: String) -> Result<i128, Error> {
        let mandate = Self::load(&env, &mandate_id)?;
        Ok(token::TokenClient::new(&env, &mandate.token)
            .balance(&env.current_contract_address()))
    }

    /// Validate, consume once, and pay from contract custody.
    ///
    /// Funds move from this contract to `mandate.recipient` — the caller
    /// supplied recipient is only checked against the mandate, never used
    /// as the transfer destination. Insufficient balance is checked before
    /// consumption, and any transfer failure rolls the whole invocation
    /// back, so the intent is not consumed unless payment lands.
    #[allow(clippy::too_many_arguments)]
    pub fn consume_and_pay(
        env: Env,
        mandate_id: String,
        agent: Address,
        recipient: Address,
        asset_code: String,
        asset_issuer: Option<Address>,
        amount: i128,
        intent_hash: BytesN<32>,
    ) -> Result<Symbol, Error> {
        agent.require_auth();
        let key = DataKey::Mandate(mandate_id.clone());
        let mut mandate = Self::load(&env, &mandate_id)?;
        Self::validate(&env, &mandate, &agent, &recipient, &asset_code, &asset_issuer, amount, &intent_hash)?;
        // Custody path is native XLM via its Stellar Asset Contract.
        if asset_issuer.is_some() {
            return Err(Error::AssetMismatch);
        }
        let token_client = token::TokenClient::new(&env, &mandate.token);
        let contract_address = env.current_contract_address();
        if token_client.balance(&contract_address) < amount {
            return Err(Error::InsufficientBalance);
        }
        mandate.consumed = true;
        env.storage().persistent().set(&key, &mandate);
        token_client.transfer(&contract_address, &MuxedAddress::from(&mandate.recipient), &amount);
        env.events()
            .publish((symbol_short!("paid"), mandate_id), amount);
        Ok(symbol_short!("PAID"))
    }

    /// Withdraw leftover custody back to the mandate owner.
    ///
    /// Only the owner recorded in the mandate can withdraw, the owner must
    /// authorize, and the destination is forced to that owner — there is
    /// no caller-supplied destination. Amount must be positive and within
    /// the contract's SAC balance for the mandate token. Custody is pooled
    /// per contract; the mandate identifies the owner and token. The owner
    /// is sovereign over their own funds, so withdrawing custody an active
    /// mandate still needs is allowed and simply makes a later
    /// `consume_and_pay` fail with `InsufficientBalance`.
    pub fn withdraw(
        env: Env,
        mandate_id: String,
        owner: Address,
        amount: i128,
    ) -> Result<Symbol, Error> {
        owner.require_auth();
        let mandate = Self::load(&env, &mandate_id)?;
        if mandate.owner != owner {
            return Err(Error::Unauthorized);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let token_client = token::TokenClient::new(&env, &mandate.token);
        let contract_address = env.current_contract_address();
        if token_client.balance(&contract_address) < amount {
            return Err(Error::InsufficientBalance);
        }
        token_client.transfer(&contract_address, &MuxedAddress::from(&mandate.owner), &amount);
        env.events()
            .publish((symbol_short!("withdraw"), mandate_id), amount);
        Ok(symbol_short!("WITHDRAWN"))
    }

    fn load(env: &Env, mandate_id: &String) -> Result<Mandate, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Mandate(mandate_id.clone()))
            .ok_or(Error::NotFound)
    }

    #[allow(clippy::too_many_arguments)]
    fn validate(
        env: &Env,
        mandate: &Mandate,
        agent: &Address,
        recipient: &Address,
        asset_code: &String,
        asset_issuer: &Option<Address>,
        amount: i128,
        intent_hash: &BytesN<32>,
    ) -> Result<(), Error> {
        if mandate.frozen {
            return Err(Error::Frozen);
        }
        if env.ledger().timestamp() > mandate.expires_at {
            return Err(Error::Expired);
        }
        if &mandate.agent != agent {
            return Err(Error::AgentMismatch);
        }
        if &mandate.recipient != recipient {
            return Err(Error::RecipientMismatch);
        }
        if &mandate.asset_code != asset_code || &mandate.asset_issuer != asset_issuer {
            return Err(Error::AssetMismatch);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount > mandate.max_amount {
            return Err(Error::AmountExceeds);
        }
        if &mandate.intent_hash != intent_hash {
            return Err(Error::IntentMismatch);
        }
        if mandate.consumed {
            return Err(Error::Replay);
        }
        Ok(())
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger as _};

    struct Fixture {
        env: Env,
        client: MandateRegistryClient<'static>,
        owner: Address,
        agent: Address,
        recipient: Address,
        attacker: Address,
        intent: BytesN<32>,
        token: Address,
        contract_id: Address,
    }

    fn fixture() -> Fixture {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        let contract_id = env.register(MandateRegistry, ());
        let client = MandateRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let recipient = Address::generate(&env);
        let attacker = Address::generate(&env);
        let intent = BytesN::from_array(&env, &[7u8; 32]);
        let sac = env.register_stellar_asset_contract_v2(owner.clone());
        let token = sac.address();
        // Owner funds contract custody with 5 XLM of test SAC.
        token::StellarAssetClient::new(&env, &token).mint(&contract_id, &50_000_000i128);
        client.register(
            &String::from_str(&env, "mandate-1"),
            &owner,
            &agent,
            &recipient,
            &String::from_str(&env, "XLM"),
            &None,
            &token,
            &10_000_000i128,
            &intent,
            &2_000u64,
            &1u32,
        );
        Fixture { env, client, owner, agent, recipient, attacker, intent, token, contract_id }
    }

    fn id(env: &Env) -> String {
        String::from_str(env, "mandate-1")
    }

    #[test]
    fn exact_payment_consumes_once_then_replay_rejected() {
        let f = fixture();
        let verdict = f.client.consume(
            &id(&f.env), &f.agent, &f.recipient,
            &String::from_str(&f.env, "XLM"), &None, &10_000_000i128, &f.intent,
        );
        assert_eq!(verdict, symbol_short!("ALLOW"));
        let replay = f.client.try_consume(
            &id(&f.env), &f.agent, &f.recipient,
            &String::from_str(&f.env, "XLM"), &None, &10_000_000i128, &f.intent,
        );
        assert_eq!(replay, Err(Ok(Error::Replay)));
    }

    #[test]
    fn recipient_swap_rejected_without_consuming() {
        let f = fixture();
        let held = f.client.try_consume(
            &id(&f.env), &f.agent, &f.attacker,
            &String::from_str(&f.env, "XLM"), &None, &1_000_000i128, &f.intent,
        );
        assert_eq!(held, Err(Ok(Error::RecipientMismatch)));
        // The sealed payment still works afterwards.
        let verdict = f.client.consume(
            &id(&f.env), &f.agent, &f.recipient,
            &String::from_str(&f.env, "XLM"), &None, &10_000_000i128, &f.intent,
        );
        assert_eq!(verdict, symbol_short!("ALLOW"));
    }

    #[test]
    fn intent_asset_amount_agent_and_expiry_mismatches_rejected() {
        let f = fixture();
        let wrong_intent = BytesN::from_array(&f.env, &[9u8; 32]);
        assert_eq!(
            f.client.try_check(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &wrong_intent),
            Err(Ok(Error::IntentMismatch))
        );
        assert_eq!(
            f.client.try_check(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "USDC"), &Some(f.owner.clone()), &1i128, &f.intent),
            Err(Ok(Error::AssetMismatch))
        );
        assert_eq!(
            f.client.try_check(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &10_000_001i128, &f.intent),
            Err(Ok(Error::AmountExceeds))
        );
        assert_eq!(
            f.client.try_check(&id(&f.env), &f.attacker, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent),
            Err(Ok(Error::AgentMismatch))
        );
        f.env.ledger().set_timestamp(2_001);
        assert_eq!(
            f.client.try_check(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent),
            Err(Ok(Error::Expired))
        );
    }

    #[test]
    fn freeze_blocks_and_unfreeze_restores() {
        let f = fixture();
        f.client.freeze(&id(&f.env), &f.owner);
        assert_eq!(
            f.client.try_consume(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent),
            Err(Ok(Error::Frozen))
        );
        f.client.unfreeze(&id(&f.env), &f.owner);
        assert_eq!(
            f.client.check(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent),
            symbol_short!("ALLOW")
        );
    }

    #[test]
    fn only_owner_can_replace_with_higher_version() {
        let f = fixture();
        // Same version rejected.
        assert_eq!(
            f.client.try_register(&id(&f.env), &f.owner, &f.agent, &f.attacker,
                &String::from_str(&f.env, "XLM"), &None, &f.token, &1i128, &f.intent, &3_000u64, &1u32),
            Err(Ok(Error::VersionNotHigher))
        );
        // Different owner rejected even with higher version.
        assert_eq!(
            f.client.try_register(&id(&f.env), &f.attacker, &f.agent, &f.attacker,
                &String::from_str(&f.env, "XLM"), &None, &f.token, &1i128, &f.intent, &3_000u64, &2u32),
            Err(Ok(Error::Unauthorized))
        );
        // Owner approves version 2 to the new recipient (approve HOLD path).
        f.client.register(&id(&f.env), &f.owner, &f.agent, &f.attacker,
            &String::from_str(&f.env, "XLM"), &None, &f.token, &1i128, &f.intent, &3_000u64, &2u32);
        let stored = f.client.get(&id(&f.env)).unwrap();
        assert_eq!(stored.version, 2);
        assert_eq!(stored.recipient, f.attacker);
        assert!(!stored.consumed);
    }


    fn token_balance(f: &Fixture, who: &Address) -> i128 {
        token::TokenClient::new(&f.env, &f.token).balance(who)
    }

    #[test]
    fn consume_and_pay_moves_custody_to_mandate_recipient() {
        let f = fixture();
        assert_eq!(token_balance(&f, &f.contract_id), 50_000_000);
        assert_eq!(token_balance(&f, &f.recipient), 0);
        let verdict = f.client.consume_and_pay(
            &id(&f.env), &f.agent, &f.recipient,
            &String::from_str(&f.env, "XLM"), &None, &10_000_000i128, &f.intent,
        );
        assert_eq!(verdict, symbol_short!("PAID"));
        assert_eq!(token_balance(&f, &f.recipient), 10_000_000);
        assert_eq!(token_balance(&f, &f.contract_id), 40_000_000);
        assert_eq!(token_balance(&f, &f.agent), 0);
        // Replay rejected, no second movement.
        assert_eq!(
            f.client.try_consume_and_pay(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &10_000_000i128, &f.intent),
            Err(Ok(Error::Replay))
        );
        assert_eq!(token_balance(&f, &f.recipient), 10_000_000);
    }

    #[test]
    fn custody_recipient_swap_rejected_and_funds_do_not_move() {
        let f = fixture();
        assert_eq!(
            f.client.try_consume_and_pay(&id(&f.env), &f.agent, &f.attacker,
                &String::from_str(&f.env, "XLM"), &None, &1_000_000i128, &f.intent),
            Err(Ok(Error::RecipientMismatch))
        );
        assert_eq!(token_balance(&f, &f.attacker), 0);
        assert_eq!(token_balance(&f, &f.contract_id), 50_000_000);
        assert!(!f.client.get(&id(&f.env)).unwrap().consumed);
    }

    #[test]
    fn custody_freeze_expiry_intent_mismatch_rejected() {
        let f = fixture();
        let wrong_intent = BytesN::from_array(&f.env, &[9u8; 32]);
        assert_eq!(
            f.client.try_consume_and_pay(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &wrong_intent),
            Err(Ok(Error::IntentMismatch))
        );
        f.client.freeze(&id(&f.env), &f.owner);
        assert_eq!(
            f.client.try_consume_and_pay(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent),
            Err(Ok(Error::Frozen))
        );
        f.client.unfreeze(&id(&f.env), &f.owner);
        f.env.ledger().set_timestamp(2_001);
        assert_eq!(
            f.client.try_consume_and_pay(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent),
            Err(Ok(Error::Expired))
        );
        assert_eq!(token_balance(&f, &f.contract_id), 50_000_000);
    }

    #[test]
    fn custody_insufficient_balance_rejected_without_consuming() {
        let f = fixture();
        // Drain custody below the mandate amount via a second mandate is
        // complex; instead register a fresh mandate above the balance.
        let big_intent = BytesN::from_array(&f.env, &[8u8; 32]);
        f.client.register(
            &String::from_str(&f.env, "mandate-big"), &f.owner, &f.agent, &f.recipient,
            &String::from_str(&f.env, "XLM"), &None, &f.token, &60_000_000i128,
            &big_intent, &2_000u64, &1u32,
        );
        assert_eq!(
            f.client.try_consume_and_pay(&String::from_str(&f.env, "mandate-big"),
                &f.agent, &f.recipient, &String::from_str(&f.env, "XLM"), &None,
                &60_000_000i128, &big_intent),
            Err(Ok(Error::InsufficientBalance))
        );
        assert!(!f.client.get(&String::from_str(&f.env, "mandate-big")).unwrap().consumed);
        assert_eq!(token_balance(&f, &f.contract_id), 50_000_000);
    }

    #[test]
    fn approve_new_version_then_custody_pay() {
        let f = fixture();
        // Owner approves the held payment by sealing v2 to the new recipient.
        f.client.register(&id(&f.env), &f.owner, &f.agent, &f.attacker,
            &String::from_str(&f.env, "XLM"), &None, &f.token, &5_000_000i128,
            &f.intent, &3_000u64, &2u32);
        let verdict = f.client.consume_and_pay(
            &id(&f.env), &f.agent, &f.attacker,
            &String::from_str(&f.env, "XLM"), &None, &5_000_000i128, &f.intent,
        );
        assert_eq!(verdict, symbol_short!("PAID"));
        assert_eq!(token_balance(&f, &f.attacker), 5_000_000);
        assert_eq!(token_balance(&f, &f.recipient), 0);
    }

    #[test]
    fn owner_withdraws_leftover_custody_after_payment() {
        let f = fixture();
        f.client.consume_and_pay(
            &id(&f.env), &f.agent, &f.recipient,
            &String::from_str(&f.env, "XLM"), &None, &10_000_000i128, &f.intent,
        );
        assert_eq!(token_balance(&f, &f.contract_id), 40_000_000);
        assert_eq!(token_balance(&f, &f.owner), 0);
        let verdict = f.client.withdraw(&id(&f.env), &f.owner, &40_000_000i128);
        assert_eq!(verdict, symbol_short!("WITHDRAWN"));
        assert_eq!(token_balance(&f, &f.contract_id), 0);
        assert_eq!(token_balance(&f, &f.owner), 40_000_000);
        assert_eq!(token_balance(&f, &f.recipient), 10_000_000);
    }

    #[test]
    fn non_owner_withdraw_rejected_and_funds_do_not_move() {
        let f = fixture();
        assert_eq!(
            f.client.try_withdraw(&id(&f.env), &f.attacker, &1_000_000i128),
            Err(Ok(Error::Unauthorized))
        );
        assert_eq!(
            f.client.try_withdraw(&id(&f.env), &f.agent, &1_000_000i128),
            Err(Ok(Error::Unauthorized))
        );
        assert_eq!(token_balance(&f, &f.contract_id), 50_000_000);
        assert_eq!(token_balance(&f, &f.attacker), 0);
    }

    #[test]
    fn withdraw_overdraw_and_non_positive_rejected() {
        let f = fixture();
        assert_eq!(
            f.client.try_withdraw(&id(&f.env), &f.owner, &50_000_001i128),
            Err(Ok(Error::InsufficientBalance))
        );
        assert_eq!(
            f.client.try_withdraw(&id(&f.env), &f.owner, &0i128),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            f.client.try_withdraw(&id(&f.env), &f.owner, &-1i128),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(token_balance(&f, &f.contract_id), 50_000_000);
    }

    #[test]
    fn owner_withdraw_before_payment_makes_consume_fail_insufficient() {
        // Owner is sovereign over their own custody: draining it is
        // allowed, and the sealed payment then fails closed instead of
        // paying from funds that are not there. Intent stays unconsumed.
        let f = fixture();
        f.client.withdraw(&id(&f.env), &f.owner, &45_000_000i128);
        assert_eq!(
            f.client.try_consume_and_pay(&id(&f.env), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &10_000_000i128, &f.intent),
            Err(Ok(Error::InsufficientBalance))
        );
        assert!(!f.client.get(&id(&f.env)).unwrap().consumed);
        assert_eq!(token_balance(&f, &f.recipient), 0);
    }

    #[test]
    fn unknown_mandate_rejected() {
        let f = fixture();
        assert_eq!(
            f.client.try_check(&String::from_str(&f.env, "nope"), &f.agent, &f.recipient,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent),
            Err(Ok(Error::NotFound))
        );
    }
}
