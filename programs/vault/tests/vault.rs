//! The vault program end to end on the running localnet, through its Rust
//! client: deposit to the one vault PDA with a one-time key, discover it by
//! the vault tag and the recipient's viewing key, release part of it with only
//! the sponsor signing, and find the change, under its own one-time key, in
//! the vault.

mod common;

use anyhow::{anyhow, Result};
use common::{airdrop, send_with, shielded_transactions, write_result, Localnet};
use solana_keypair::Keypair;
use solana_signer::Signer;
use spr_interface::event::{MessageData, OutputDataEncoding};
use spr_keypair::{random_blinding, x25519::X25519Pubkey, ShieldedKeypair};
use spr_program::{
    from_bytes,
    instruction::{AssetDeposit, Deposit, DepositAsset},
    proof::compressed_proof,
    DataUtxo, InputRecords, ProgramOwner, TransactionOptions,
};
use spr_transaction::{
    decrypt_spendable,
    keys::{ShieldedKeys, TransactionKeyRequest},
    AssetRegistry, ShieldedTransaction, SOL_MINT,
};
use vault_program::{
    circuits::{
        claim, vault_authority, vault_owner, DepositClient, DepositPrivateInputsClient,
        DepositPublicInputsClient, ReleaseClient, ReleasePrivateInputsClient,
        ReleasePublicInputsClient, VaultTerms,
    },
    client::{DepositInstruction, SponsoredInstruction},
    instructions::{deposit::slot as deposit_slot, release::slot as release_slot},
    key_fields, onetime, VAULT_OWNER_HASH, VAULT_PDA,
};

const SHIELDED: u64 = 500_000_000;
const VAULT_AMOUNT: u64 = 123_000_000;
const PAYOUT: u64 = 100_000_000;

fn circuit(name: &str) -> String {
    format!("{}/../target/zk/vault-program/{name}", env!("CARGO_MANIFEST_DIR"))
}

fn onetime_key(base: &X25519Pubkey) -> Result<onetime::Onetime> {
    onetime::derive(base.as_bytes()).map_err(|error| anyhow!("no one-time key: {error:?}"))
}

/// The vault message that carries a vault output's R.
fn r_message(onetime: &onetime::Onetime) -> MessageData {
    MessageData {
        view_tag: VAULT_PDA.to_bytes(),
        data: onetime.r.to_vec(),
    }
}

/// Opens the vault output with commitment `hash` as its recipient: R from the
/// transaction's vault message, the one-time key from the output's clear
/// field, both checked against the recipient's viewing scalar `v`. Returns
/// the plaintext and the leaf index.
fn open_vault_output(transactions: &[ShieldedTransaction], hash: &[u8; 32], v: &onetime::Scalar) -> Result<(Vec<u8>, u64)> {
    let vault_tag = VAULT_PDA.to_bytes();
    for tx in transactions {
        let (Some(tx_viewing_pk), Some(salt)) = (tx.tx_viewing_pk, tx.salt) else {
            continue;
        };
        let rs: Vec<&[u8]> = tx.messages.iter().filter(|message| message.view_tag == vault_tag).map(|message| message.data.as_slice()).collect();
        let vault_slots = tx.output_slots.iter().enumerate().filter(|(_, slot)| slot.view_tag == vault_authority().confidential_view_tag());
        for (position, (slot_index, slot)) in vault_slots.enumerate() {
            if slot.output_context.hash != *hash {
                continue;
            }
            let r: &[u8; 33] = rs.get(position).copied().ok_or_else(|| anyhow!("no R for this vault output"))?.try_into()?;
            let Some(OutputDataEncoding::Encrypted(blob)) = slot.output_data() else {
                return Err(anyhow!("the vault output is not encrypted"));
            };
            // The scheme byte, then the clear viewing-key field, then the ciphertext.
            let body = blob.get(1..).ok_or_else(|| anyhow!("empty payload"))?;
            let key: [u8; 33] = body.get(..33).ok_or_else(|| anyhow!("short payload"))?.try_into()?;
            let secret = onetime::recognize(v, r, &key).ok_or_else(|| anyhow!("the one-time key is not the recipient's"))?;
            let plaintext = onetime::open(&secret, tx_viewing_pk.as_bytes(), &key, &salt, slot_index as u32, &body[33..])
                .map_err(|error| anyhow!("cannot open the vault output: {error:?}"))?;
            return Ok((plaintext, slot.output_context.leaf_index));
        }
    }
    Err(anyhow!("no vault output with this commitment"))
}

/// Amount and blinding of a confidential plaintext (asset id u64, amount u64, blinding).
fn amount_and_blinding(plaintext: &[u8]) -> Result<(u64, [u8; 32])> {
    let amount = u64::from_le_bytes(plaintext.get(8..16).ok_or_else(|| anyhow!("short plaintext"))?.try_into()?);
    let blinding = plaintext.get(16..48).ok_or_else(|| anyhow!("short plaintext"))?.try_into()?;
    Ok((amount, blinding))
}

#[test]
fn deposit_then_release_by_secret() -> Result<()> {
    let localnet = Localnet::connect()?;
    let sponsor = Keypair::new();
    let depositor = ShieldedKeypair::from_keypair(&Keypair::new())?;
    let recipient = ShieldedKeypair::from_keypair(&Keypair::new())?;
    airdrop(&localnet, &sponsor.pubkey(), 5_000_000_000)?;

    let depositor_address = depositor.shielded_address()?;
    let deposit = Deposit {
        tree: localnet.tree,
        depositor: sponsor.pubkey(),
        deposits: vec![AssetDeposit {
            asset: DepositAsset::Sol,
            view_tag: depositor_address.confidential_view_tag()?,
            owner: depositor_address.owner_hash()?,
            amount: SHIELDED,
            memo: None,
        }],
    }
    .instruction()?;
    let (_, slot) = send_with(&localnet, &[&sponsor], deposit)?;
    let assets = AssetRegistry::default();
    let context = || TransactionOptions {
        blinding_seed: Some(random_blinding()),
        output_tree_id: Some(localnet.tree_id),
    };
    let transactions = shielded_transactions(
        &localnet,
        vec![depositor_address.confidential_view_tag()?],
        slot,
    )?;
    let source = decrypt_spendable(&depositor, &transactions, &assets)?
        .balances
        .get_balance(SOL_MINT)
        .ok_or_else(|| anyhow!("the depositor holds no SOL"))?
        .utxos
        .clone();

    let random_secret = || {
        from_bytes(&{
            let mut bytes = random_blinding();
            bytes[0] = 0;
            bytes
        })
    };
    let secret = random_secret()?;
    let change_secret = random_secret()?;
    let change_keys = ShieldedKeypair::from_keypair(&Keypair::new())?;
    let vault = vault_authority();
    let recipient_address = recipient.shielded_address()?;
    let depositor_owner = *InputRecords::new().address(&depositor_address)?.owner();
    let vault_key = onetime_key(&recipient_address.viewing_pubkey)?;
    let [vault_r_lo, vault_r_hi] = key_fields(&vault_key.r).map(|half| from_bytes(&half));
    let transaction = DepositClient {
        private: DepositPrivateInputsClient {
            tx_context: context(),
            token_utxos_asset_a: source,
            amount: VAULT_AMOUNT,
            claim: claim(&secret)?,
        },
        public: DepositPublicInputsClient {
            vault_owner: vault.address(X25519Pubkey::from_bytes(vault_key.key)?)?,
            depositor_identity: depositor_owner.key().identity()?,
            vault_r_lo: vault_r_lo?,
            vault_r_hi: vault_r_hi?,
        },
    }
    .prepare(&depositor_address, sponsor.pubkey())?;
    let deposited = transaction.finalized.output_utxos()[deposit_slot::VAULT].clone();
    let deposited_hash = transaction.finalized.output_hashes()?[deposit_slot::VAULT];
    let proof = compressed_proof(
        &xark::prover::circuit_at(circuit("deposit"))
            .prove(transaction.proof_inputs)?
            .proof,
    )
    .map_err(anyhow::Error::msg)?;
    let mut inputs = transaction.finalized.encrypt_with_keys(&depositor)?;
    inputs.external_data.messages.push(r_message(&vault_key));
    let transact = localnet.client.prove_transact(inputs, None, &depositor)?;
    let (deposit_signature, deposit_slot) = send_with(
        &localnet,
        &[&sponsor, &depositor],
        DepositInstruction {
            depositor: depositor.pubkey(),
            payer: sponsor.pubkey(),
            tree: localnet.tree,
            proof,
            viewing_pubkey: vault_key.key,
            transact,
        }
        .instruction()?,
    )?;

    // The recipient finds the vault UTXO by the vault tag: its viewing key
    // derives the output's one-time key from R and opens it.
    let tagged = shielded_transactions(&localnet, vec![vault.confidential_view_tag()], deposit_slot)?;
    let recipient_v = onetime::scalar_from_x25519_secret(&recipient.viewing_key.secret_bytes());
    let (plaintext, leaf_index) = open_vault_output(&tagged, &deposited_hash, &recipient_v)?;
    assert_eq!(amount_and_blinding(&plaintext)?, (VAULT_AMOUNT, deposited.blinding));
    let DataUtxo {
        utxo: vault_utxo,
        data: terms,
        address: _,
    } = DataUtxo::<VaultTerms>::try_from(vault.input(&deposited, localnet.tree_id, leaf_index)?)?;
    assert_eq!(terms.claim, claim(&secret)?);
    assert_eq!(vault_utxo.utxo.amount, VAULT_AMOUNT);

    // The change resolves to the sender: the vault address with the change's
    // one-time key, which the change key derives from R.
    let change_static = change_keys.shielded_address()?.viewing_pubkey;
    let change_key = onetime_key(&change_static)?;
    let change_viewing = X25519Pubkey::from_bytes(change_key.key)?;
    let [change_r_lo, change_r_hi] = key_fields(&change_key.r).map(|half| from_bytes(&half));
    let sender = vault.address(change_viewing)?;
    let transaction = ReleaseClient {
        private: ReleasePrivateInputsClient {
            tx_context: context(),
            vault_owner: vault_owner(change_viewing)?,
            vault: vault_utxo,
            terms: terms.into(),
            secret,
            recipient: recipient_address,
            payout_amount: PAYOUT,
            change_amount: VAULT_AMOUNT - PAYOUT,
            change_claim: claim(&change_secret)?,
        },
        public: ReleasePublicInputsClient {
            vault_owner_hash: from_bytes(&VAULT_OWNER_HASH)?,
            change_r_lo: change_r_lo?,
            change_r_hi: change_r_hi?,
        },
    }
    .prepare(&sender, sponsor.pubkey())?;
    let change_hash = transaction.finalized.output_hashes()?[release_slot::CHANGE];
    let proof = compressed_proof(
        &xark::prover::circuit_at(circuit("release"))
            .prove(transaction.proof_inputs)?
            .proof,
    )
    .map_err(anyhow::Error::msg)?;
    // The sender is the vault address, not the change key's own: the change
    // key derives the transaction viewing key for it.
    let tx_viewing_key = change_keys
        .transaction_keys(&[TransactionKeyRequest {
            viewing_pubkey: change_static,
            first_nullifier: transaction.finalized.first_nullifier()?,
        }])?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("no transaction viewing key"))?;
    let mut inputs = transaction.finalized.encrypt_with_viewing_key(&tx_viewing_key)?;
    inputs.external_data.messages.push(r_message(&change_key));
    let transact = localnet.client.prove_transact(inputs, None, &ProgramOwner::nullifier_key())?;
    let (release_signature, release_slot) = send_with(
        &localnet,
        &[&sponsor],
        SponsoredInstruction {
            sponsor: sponsor.pubkey(),
            tree: localnet.tree,
            proof,
            transact,
        }
        .release()?,
    )?;

    let received = shielded_transactions(
        &localnet,
        vec![recipient_address.confidential_view_tag()?],
        release_slot,
    )?;
    let balance = decrypt_spendable(&recipient, &received, &assets)?
        .balances
        .get_balance(SOL_MINT)
        .map(|balance| balance.amount);
    assert_eq!(balance, Some(PAYOUT));

    // The rest stays in the vault, under a one-time key only the change key recognizes.
    let tagged = shielded_transactions(&localnet, vec![vault.confidential_view_tag()], release_slot)?;
    let change_v = onetime::scalar_from_x25519_secret(&change_keys.viewing_key.secret_bytes());
    let (plaintext, _) = open_vault_output(&tagged, &change_hash, &change_v)?;
    assert_eq!(amount_and_blinding(&plaintext)?.0, VAULT_AMOUNT - PAYOUT);
    assert!(open_vault_output(&tagged, &change_hash, &recipient_v).is_err(), "only the change key recognizes the change");
    let _ = claim(&change_secret)?;

    write_result(
        "vault-rust",
        serde_json::json!({
            "deposit": deposit_signature.to_string(),
            "release": release_signature.to_string(),
            "amount": VAULT_AMOUNT,
            "payout": PAYOUT,
        }),
    )
}
