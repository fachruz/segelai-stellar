#![no_std]

//! SegelAI mandate registry on Soroban.
//!
//! The owner seals a payment mandate on-chain: agent, recipient, asset,
//! amount ceiling, intent hash, expiry, and version. A payment intent can
//! be consumed exactly once, and only when every structured field matches
//! the sealed mandate. Recipient swaps, intent swaps, ceiling breaches,
//! expiry, freeze, and replay are rejected by the contract itself, before
//! any payment transaction is built by the off-chain adapter.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
    String, Symbol,
};

#[derive(Clone)]
#[contracttype]
pub struct Mandate {
    pub owner: Address,
    pub agent: Address,
    pub recipient: Address,
    pub asset_code: String,
    pub asset_issuer: Option<Address>,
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
        client.register(
            &String::from_str(&env, "mandate-1"),
            &owner,
            &agent,
            &recipient,
            &String::from_str(&env, "XLM"),
            &None,
            &10_000_000i128,
            &intent,
            &2_000u64,
            &1u32,
        );
        Fixture { env, client, owner, agent, recipient, attacker, intent }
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
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent, &3_000u64, &1u32),
            Err(Ok(Error::VersionNotHigher))
        );
        // Different owner rejected even with higher version.
        assert_eq!(
            f.client.try_register(&id(&f.env), &f.attacker, &f.agent, &f.attacker,
                &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent, &3_000u64, &2u32),
            Err(Ok(Error::Unauthorized))
        );
        // Owner approves version 2 to the new recipient (approve HOLD path).
        f.client.register(&id(&f.env), &f.owner, &f.agent, &f.attacker,
            &String::from_str(&f.env, "XLM"), &None, &1i128, &f.intent, &3_000u64, &2u32);
        let stored = f.client.get(&id(&f.env)).unwrap();
        assert_eq!(stored.version, 2);
        assert_eq!(stored.recipient, f.attacker);
        assert!(!stored.consumed);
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
