//! What the native circuit tests share: keys, inputs, and builders for each
//! circuit through its generated client.

#![allow(dead_code, unused_imports)]

pub use pinocchio::Address;
pub use solana_signature::Signature;
pub use spr_keypair::{random_blinding, x25519::X25519Pubkey, ShieldedKeypair, SigningKey};
pub use spr_program::{from_bytes, ClientError, CircuitErrorKind, Field, InputRecords, ProgramTransaction, TransactionOptions, UtxoOwner};
pub use solana_address::Address as SolanaAddress;
pub use spr_transaction::{instructions::transact::SettlementTransfer, utxo::Utxo, Data, Mint, WalletUtxo};
pub use vault_program::{
    circuits::{
        babyjub::{mul_base, Point},
        claim, lock_owner,
        universal::{reveal, reveal_mask, PATH_CLAIM, PATH_LATE_CLAIM, PATH_REFUND, PATH_TRANSFER},
        vault_authority, vault_owner, DepositClient, DepositPrivateInputsClient, DepositPublicInputsClient, LockTerms,
        ReleaseClient, ReleasePrivateInputsClient, ReleasePublicInputsClient, ShieldClient, ShieldPrivateInputsClient,
        ShieldPublicInputsClient, UnshieldClient, UnshieldPrivateInputsClient, UnshieldPublicInputsClient,
        VaultTerms, VaultUniversalClient, VaultUniversalPrivateInputsClient, VaultUniversalPublicInputsClient,
    },
    error::VaultError,
    instructions::{deposit, release as release_ix, transfer as transfer_ix},
    key_fields, VAULT_OWNER_HASH,
};

pub const TREE_ID: u16 = 0;

pub fn keypair(seed: u8) -> ShieldedKeypair {
    ShieldedKeypair::from_keypair(SigningKey::from_ed25519_bytes(&[seed; 32])).expect("keypair")
}

pub fn viewing(keypair: &ShieldedKeypair) -> X25519Pubkey {
    keypair.shielded_address().expect("address").viewing_pubkey
}

/// A test SPL mint: its address bytes and an asset id past SOL's.
pub fn token(byte: u8) -> Mint {
    Mint::new(SolanaAddress::new_from_array([byte; 32]), 1 + u64::from(byte))
}

pub fn token_input(owner: &ShieldedKeypair, amount: u64, leaf_index: u64) -> WalletUtxo {
    token_input_of(owner, Mint::SOL, amount, leaf_index)
}

pub fn token_input_of(owner: &ShieldedKeypair, asset: Mint, amount: u64, leaf_index: u64) -> WalletUtxo {
    let address = owner.shielded_address().expect("owner address");
    let utxo = Utxo {
        owner: owner.signing_pubkey(),
        asset,
        amount,
        blinding: random_blinding(),
        ring_program_id: None,
        data: Data::default(),
    };
    let utxo_hash = utxo
        .hash(&address.nullifier_pubkey, &[0u8; 32], &[0u8; 32], TREE_ID)
        .expect("utxo hash");
    WalletUtxo {
        nullifier: owner.nullifier(&utxo_hash, &utxo.blinding).expect("nullifier"),
        tx_viewing_key: None,
        utxo,
        nullifier_pubkey: address.nullifier_pubkey,
        utxo_hash,
        data_hash: None,
        ring_data_hash: None,
        tree_id: TREE_ID,
        leaf_index,
        latest_tree_id: Some(TREE_ID),
        slot: 0,
        tx_signature: Signature::default(),
        slot_index: 0,
    }
}

pub fn secret(seed: u8) -> Field {
    let mut bytes = [seed; 32];
    bytes[0] = 0;
    from_bytes(&bytes).expect("secret")
}

pub fn context() -> TransactionOptions {
    TransactionOptions {
        blinding_seed: Some(random_blinding()),
        output_tree_id: Some(TREE_ID),
    }
}

pub fn payer() -> Address {
    Address::new_from_array([7; 32])
}

pub fn the_vault_owner() -> UtxoOwner {
    vault_owner(viewing(&keypair(99))).expect("vault owner")
}

pub fn owner_hash() -> Field {
    from_bytes(&VAULT_OWNER_HASH).expect("owner hash")
}

/// The public inputs of an output's R; the circuits bind them and use nothing else of them.
pub fn r_fields(byte: u8) -> [Field; 2] {
    let mut key = [byte; 33];
    key[0] = 4;
    key_fields(&key).map(|half| from_bytes(&half).expect("R half"))
}

pub fn requirement_failed<T>(result: Result<T, ClientError>) -> bool {
    matches!(
        result,
        Err(ClientError::Circuit(ref circuit)) if matches!(circuit.kind(), CircuitErrorKind::RequirementFailed { .. })
    )
}

pub fn deposit(depositor: &ShieldedKeypair, recipient: &ShieldedKeypair, held: u64, amount: u64, secret: &Field) -> Result<ProgramTransaction, ClientError> {
    deposit_of(Mint::SOL, depositor, recipient, held, amount, secret)
}

pub fn deposit_of(asset: Mint, depositor: &ShieldedKeypair, recipient: &ShieldedKeypair, held: u64, amount: u64, secret: &Field) -> Result<ProgramTransaction, ClientError> {
    deposit_claim(asset, depositor, recipient, held, amount, claim(secret)?)
}

pub fn deposit_claim(asset: Mint, depositor: &ShieldedKeypair, recipient: &ShieldedKeypair, held: u64, amount: u64, claim: Field) -> Result<ProgramTransaction, ClientError> {
    let address = depositor.shielded_address().expect("address");
    let owner = *InputRecords::new().address(&address)?.owner();
    DepositClient {
        private: DepositPrivateInputsClient {
            tx_context: context(),
            token_utxos_asset_a: vec![token_input_of(depositor, asset, held, 3)],
            amount,
            claim,
        },
        public: DepositPublicInputsClient {
            vault_owner: vault_authority().address(viewing(recipient))?,
            depositor_identity: owner.key().identity()?,
            vault_r_lo: r_fields(1)[0],
            vault_r_hi: r_fields(1)[1],
        },
    }
    .prepare(&address, payer())
}

/// A vault UTXO and what spends it.
#[derive(Clone)]
pub struct Spend {
    pub utxo: WalletUtxo,
    pub claim: Field,
    pub secret: Field,
}

pub fn vault_output(transaction: &ProgramTransaction, slot: usize, leaf: u64, secret: Field) -> Spend {
    let output = &transaction.finalized.output_utxos()[slot];
    Spend {
        utxo: vault_authority().input(output, TREE_ID, leaf).expect("vault input"),
        claim: claim(&secret).expect("claim"),
        secret,
    }
}

pub fn deposited(amount: u64, seed: u8, leaf: u64) -> Spend {
    deposited_of(Mint::SOL, amount, seed, leaf)
}

pub fn deposited_of(asset: Mint, amount: u64, seed: u8, leaf: u64) -> Spend {
    let the_secret = secret(seed);
    let transaction = deposit_of(asset, &keypair(1), &keypair(2), amount, amount, &the_secret).expect("deposit");
    vault_output(&transaction, deposit::slot::VAULT, leaf, the_secret)
}

pub fn vault_sender(seed: u8) -> spr_keypair::ShieldedAddress {
    vault_authority().address(viewing(&keypair(seed))).expect("vault address")
}

pub fn shield(asset: Mint, source: [u8; 32], amount: u64) -> Result<ProgramTransaction, ClientError> {
    let sender = vault_sender(52);
    ShieldClient {
        private: ShieldPrivateInputsClient {
            tx_context: context(),
            vault_owner: the_vault_owner(),
            address_seed: secret(30),
            asset,
            source,
            amount,
            claim: claim(&secret(43))?,
            zero_claim: claim(&secret(44))?,
        },
        public: ShieldPublicInputsClient {
            vault_owner_hash: owner_hash(),
            zero_r_lo: r_fields(5)[0],
            zero_r_hi: r_fields(5)[1],
            vault_r_lo: r_fields(6)[0],
            vault_r_hi: r_fields(6)[1],
        },
    }
    .prepare(&sender, payer())
}

/// The claim of the B2 fee outputs (`TREASURY_OWNER`).
pub fn treasury() -> Field {
    claim(&secret(60)).expect("treasury claim")
}

pub fn unshield(input: &Spend, recipient: [u8; 32], payout: u64, fee: u64, change: u64) -> Result<ProgramTransaction, ClientError> {
    let sender = vault_sender(53);
    UnshieldClient {
        private: UnshieldPrivateInputsClient {
            tx_context: context(),
            vault_owner: the_vault_owner(),
            vault: input.utxo.clone(),
            terms: VaultTerms { claim: input.claim }.into(),
            secret: input.secret,
            recipient,
            payout_amount: payout,
            fee_amount: fee,
            change_amount: change,
            change_claim: claim(&secret(45))?,
        },
        public: UnshieldPublicInputsClient {
            vault_owner_hash: owner_hash(),
            fee_r_lo: r_fields(7)[0],
            fee_r_hi: r_fields(7)[1],
            change_r_lo: r_fields(8)[0],
            change_r_hi: r_fields(8)[1],
            treasury_owner: treasury(),
        },
    }
    .prepare(&sender, payer())
}

/// A lock note's secrets; `terms` derives its public opening.
#[derive(Clone)]
pub struct Lock {
    pub claimant_share: Field,
    pub claimant_key: Field,
    pub refunder_share: Field,
    pub refunder_key: Field,
    pub code: Field,
    pub refund_slot: u64,
    pub late_claim_slot: u64,
    pub refund_owner: Field,
    pub fee_bps: u16,
}

impl Lock {
    pub fn new(fee_bps: u16) -> Self {
        Lock {
            claimant_share: secret(80),
            claimant_key: secret(81),
            refunder_share: secret(82),
            refunder_key: secret(83),
            code: secret(84),
            refund_slot: 1_000,
            late_claim_slot: 2_000,
            refund_owner: claim(&secret(85)).expect("refund owner"),
            fee_bps,
        }
    }

    pub fn terms(&self) -> LockTerms {
        let (s_c, p_c) = (mul_base(&self.claimant_share), mul_base(&self.claimant_key));
        let (s_r, p_r) = (mul_base(&self.refunder_share), mul_base(&self.refunder_key));
        LockTerms {
            claimant_share_x: s_c.x,
            claimant_share_y: s_c.y,
            claimant_key_x: p_c.x,
            claimant_key_y: p_c.y,
            refunder_share_x: s_r.x,
            refunder_share_y: s_r.y,
            refunder_key_x: p_r.x,
            refunder_key_y: p_r.y,
            code_hash: spr_program::poseidon(&[self.code]).expect("code hash"),
            refund_slot: self.refund_slot,
            late_claim_slot: self.late_claim_slot,
            refund_owner: self.refund_owner,
            fee_bps: self.fee_bps,
        }
    }

    /// A deposit of `amount` into a lock note with these terms.
    pub fn note(&self, amount: u64, leaf: u64) -> Spend {
        let lock_claim = lock_owner(&self.terms()).expect("lock hash");
        let transaction = deposit_claim(Mint::SOL, &keypair(1), &keypair(2), amount, amount, lock_claim).expect("deposit");
        let output = &transaction.finalized.output_utxos()[deposit::slot::VAULT];
        Spend { utxo: vault_authority().input(output, TREE_ID, leaf).expect("vault input"), claim: lock_claim, secret: Field::zero() }
    }
}

/// One vault_universal proof's inputs.
pub struct Universal {
    pub path: u8,
    pub a: Spend,
    pub b: Option<Spend>,
    pub lock: Option<Lock>,
    pub share: Field,
    pub code: Field,
    pub out: Outputs,
    pub slot_bound: u64,
    /// Replaces the reveal the path computes.
    pub reveal: Option<([Field; 2], Field)>,
}

pub const NONCE_SEED: u8 = 70;

impl Universal {
    pub fn transfer(inputs: &[Spend], out: Outputs) -> Self {
        Universal {
            path: PATH_TRANSFER,
            a: inputs[0].clone(),
            b: inputs.get(1).cloned(),
            lock: None,
            share: Field::zero(),
            code: Field::zero(),
            out,
            slot_bound: 0,
            reveal: None,
        }
    }

    pub fn lock(path: u8, lock: &Lock, note: &Spend, out: Outputs, slot_bound: u64) -> Self {
        let share = if path == PATH_REFUND { lock.refunder_share } else { lock.claimant_share };
        Universal {
            path,
            a: note.clone(),
            b: None,
            lock: Some(lock.clone()),
            share,
            code: lock.code,
            out,
            slot_bound,
            reveal: None,
        }
    }

    /// The reveal a lock path makes: to P_r on REFUND, to P_c otherwise.
    /// TRANSFER reveals nothing, so any R and c pass; these are fixed ones.
    pub fn computed_reveal(&self) -> ([Field; 2], Field) {
        match &self.lock {
            Some(lock) if self.path != PATH_TRANSFER => {
                let key = if self.path == PATH_REFUND { lock.refunder_key } else { lock.claimant_key };
                reveal(&self.share, &mul_base(&key), &secret(NONCE_SEED)).expect("reveal")
            }
            _ => (r_fields(9), secret(10)),
        }
    }

    pub fn prove(&self) -> Result<ProgramTransaction, ClientError> {
        // The sender is the vault address with the change key; both vault outputs resolve to it.
        let sender = vault_authority().address(viewing(&keypair(50)))?;
        let (input_b, terms_b, secret_b) = match &self.b {
            Some(b) => (b.utxo.clone(), VaultTerms { claim: b.claim }, b.secret),
            None => (WalletUtxo::dummy(TREE_ID).expect("dummy"), VaultTerms::default(), Field::zero()),
        };
        let lock = self.lock.as_ref().map(Lock::terms).unwrap_or_else(no_lock);
        let ([reveal_r_lo, reveal_r_hi], reveal_c) = self.reveal.unwrap_or_else(|| self.computed_reveal());
        VaultUniversalClient {
            private: VaultUniversalPrivateInputsClient {
                tx_context: context(),
                vault_owner: the_vault_owner(),
                path: self.path,
                input_a: self.a.utxo.clone(),
                terms_a: VaultTerms { claim: self.a.claim }.into(),
                secret_a: self.a.secret,
                input_b,
                terms_b: terms_b.into(),
                secret_b,
                lock: lock.into(),
                share: self.share,
                code: self.code,
                nonce: if self.lock.is_some() { secret(NONCE_SEED) } else { Field::zero() },
                payment_amount: self.out.payment,
                payment_claim: self.out.payment_claim,
                change_amount: self.out.change,
                change_claim: self.out.change_claim,
            },
            public: VaultUniversalPublicInputsClient {
                vault_owner_hash: owner_hash(),
                payment_r_lo: r_fields(2)[0],
                payment_r_hi: r_fields(2)[1],
                change_r_lo: r_fields(3)[0],
                change_r_hi: r_fields(3)[1],
                reveal_r_lo,
                reveal_r_hi,
                reveal_c,
                slot_bound: Field::from(self.slot_bound),
                treasury_owner: treasury(),
            },
        }
        .prepare(&sender, payer())
    }
}

/// TRANSFER's lock opening: all zero, unused.
pub fn no_lock() -> LockTerms {
    let zero = Field::zero();
    LockTerms {
        claimant_share_x: zero,
        claimant_share_y: zero,
        claimant_key_x: zero,
        claimant_key_y: zero,
        refunder_share_x: zero,
        refunder_share_y: zero,
        refunder_key_x: zero,
        refunder_key_y: zero,
        code_hash: zero,
        refund_slot: 0,
        late_claim_slot: 0,
        refund_owner: zero,
        fee_bps: 0,
    }
}

/// Unmasks a reveal with the secret of the key it was made to.
pub fn unmask(reveal: &([Field; 2], Field), nonce: &Field, key_secret: &Field) -> Field {
    // The test knows R's point; the helper decompresses it from the halves.
    let r = mul_base(nonce);
    assert_eq!(vault_program::circuits::babyjub::compress(&r), reveal.0);
    reveal.1 - reveal_mask(&r, key_secret).expect("mask")
}

#[derive(Clone)]
pub struct Outputs {
    pub payment: u64,
    pub payment_claim: Field,
    pub change: u64,
    pub change_claim: Field,
}

impl Outputs {
    pub fn paying(mut self, claim: Field) -> Self {
        self.payment_claim = claim;
        self
    }
    pub fn changing(mut self, claim: Field) -> Self {
        self.change_claim = claim;
        self
    }
}

pub fn outputs(payment: u64, change: u64) -> Outputs {
    Outputs {
        payment,
        payment_claim: claim(&secret(40)).expect("claim"),
        change,
        change_claim: claim(&secret(41)).expect("claim"),
    }
}

pub fn transfer(inputs: &[Spend], out: &Outputs) -> Result<ProgramTransaction, ClientError> {
    assert!(matches!(inputs.len(), 1 | 2), "one or two inputs");
    Universal::transfer(inputs, out.clone()).prove()
}

pub fn release(input: &Spend, recipient: &ShieldedKeypair, payout: u64, change: u64) -> Result<ProgramTransaction, ClientError> {
    let sender = vault_authority().address(viewing(&keypair(51)))?;
    ReleaseClient {
        private: ReleasePrivateInputsClient {
            tx_context: context(),
            vault_owner: the_vault_owner(),
            vault: input.utxo.clone(),
            terms: VaultTerms { claim: input.claim }.into(),
            secret: input.secret,
            recipient: recipient.shielded_address().expect("recipient"),
            payout_amount: payout,
            change_amount: change,
            change_claim: claim(&secret(42))?,
        },
        public: ReleasePublicInputsClient {
            vault_owner_hash: owner_hash(),
            change_r_lo: r_fields(4)[0],
            change_r_hi: r_fields(4)[1],
        },
    }
    .prepare(&sender, payer())
}

pub fn amounts(transaction: &ProgramTransaction) -> Vec<u64> {
    transaction.finalized.output_utxos().iter().map(|output| output.amount).collect()
}

pub fn all_vault_owned(transaction: &ProgramTransaction) -> bool {
    transaction
        .finalized
        .output_utxos()
        .iter()
        .all(|output| output.owner_tag == Some(vault_authority().confidential_view_tag()) && !output.compact)
}
