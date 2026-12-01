//! Gate: the unmodified timelock escrow (`base/`) locks then withdraws on the
//! running localnet. Adapted from zolana `sdk-tests/timelock-escrow/program/
//! tests/escrow.rs` at cli-v0.10.0 (Apache-2.0): the flow and assertions are
//! the same; the harness connects to `scripts/localnet.sh` instead of
//! starting its own fixture localnet.

mod common;

use anyhow::{anyhow, Result};
use common::{airdrop, send, shielded_transactions, write_result, Localnet};
use solana_keypair::Keypair;
use solana_signer::Signer;
use spr_keypair::{random_blinding, ShieldedKeypair};
use spr_program::{
    instruction::{AssetDeposit, Deposit, DepositAsset},
    proof::compressed_proof,
    DataUtxo, InputRecords, ProgramOwner, TransactionOptions,
};
use spr_transaction::{decrypt_spendable, AssetRegistry, WalletUtxo, SOL_MINT};
use timelock_escrow_program::{
    circuits::{
        escrow_authority, EscrowClient, EscrowPrivateInputsClient, EscrowPublicInputsClient,
        EscrowTerms, WithdrawClient, WithdrawPrivateInputsClient, WithdrawPublicInputsClient,
    },
    client::{EscrowInstruction, WithdrawInstruction},
    instructions::escrow::slot,
};

const DEPOSITS: [u64; 2] = [250_000_000, 250_000_000];
const LOCK_AMOUNT: u64 = 300_000_000;
const UNLOCK_TIMESTAMP: u64 = 1_000_000;

fn circuit(name: &str) -> String {
    format!(
        "{}/../target/zk/timelock-escrow-program/{name}",
        env!("CARGO_MANIFEST_DIR")
    )
}

#[test]
fn base_escrow_then_withdraw() -> Result<()> {
    let localnet = Localnet::connect()?;
    let payer = Keypair::new();
    let creator = ShieldedKeypair::from_keypair(&Keypair::new())?;
    let mut signatures = Vec::new();
    signatures.push(("airdrop-payer", airdrop(&localnet, &payer.pubkey(), 2_000_000_000)?));
    signatures.push((
        "airdrop-creator",
        airdrop(&localnet, &creator.pubkey(), 1_000_000_000)?,
    ));

    let address = creator.shielded_address()?;
    let deposits = DEPOSITS
        .into_iter()
        .map(|amount| {
            Ok(AssetDeposit {
                asset: DepositAsset::Sol,
                view_tag: address.confidential_view_tag()?,
                owner: address.owner_hash()?,
                amount,
                memo: None,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let deposit = Deposit {
        tree: localnet.tree,
        depositor: payer.pubkey(),
        deposits,
    }
    .instruction()?;
    let (deposit_signature, deposit_slot) = send(&localnet, &payer, deposit)?;
    signatures.push(("deposit", deposit_signature));

    let creator_pubkey = creator.pubkey();
    let authority = escrow_authority(&creator_pubkey);
    let tags = || -> Result<Vec<[u8; 32]>> {
        Ok(vec![
            creator.shielded_address()?.confidential_view_tag()?,
            authority.confidential_view_tag(),
        ])
    };
    let assets = AssetRegistry::default();
    let context = || TransactionOptions {
        blinding_seed: Some(random_blinding()),
        output_tree_id: Some(localnet.tree_id),
    };
    let shielded = DEPOSITS.iter().sum::<u64>();

    let transactions = shielded_transactions(&localnet, tags()?, deposit_slot)?;
    let balances = decrypt_spendable(&creator, &transactions, &assets)?.balances;
    let balance = balances
        .get_balance(SOL_MINT)
        .ok_or_else(|| anyhow!("the creator holds no SOL"))?;
    assert_eq!(balance.amount, shielded);
    assert_eq!(balance.utxos.len(), DEPOSITS.len());

    let creator_owner = *InputRecords::new().address(&address)?.owner();
    let transaction = EscrowClient {
        private: EscrowPrivateInputsClient {
            tx_context: context(),
            token_utxos_asset_a: balance.utxos.clone(),
            unlock: UNLOCK_TIMESTAMP,
            amount: LOCK_AMOUNT,
        },
        public: EscrowPublicInputsClient {
            escrow_owner: authority.address(address.viewing_pubkey)?,
            creator_identity: creator_owner.key().identity()?,
        },
    }
    .prepare(&address, creator_pubkey)?;
    let result = xark::prover::circuit_at(circuit("escrow")).prove(transaction.proof_inputs)?;
    let proof = compressed_proof(&result.proof).map_err(anyhow::Error::msg)?;
    let spp_proof_inputs = transaction.finalized.encrypt_with_keys(&creator)?;
    let escrow_output = spp_proof_inputs
        .output_utxos
        .get(slot::ESCROW)
        .cloned()
        .ok_or_else(|| anyhow!("the escrow transaction has no escrow output"))?;
    let transact = localnet
        .client
        .prove_transact(spp_proof_inputs, None, &creator)?;
    let (escrow_signature, escrow_slot) = send(
        &localnet,
        &creator,
        EscrowInstruction {
            creator: creator_pubkey,
            tree: localnet.tree,
            proof,
            viewing_pubkey: *address.viewing_pubkey.as_bytes(),
            transact,
        }
        .instruction()?,
    )?;
    signatures.push(("escrow", escrow_signature));

    let transactions = shielded_transactions(&localnet, tags()?, escrow_slot)?;
    let balances = decrypt_spendable(&creator, &transactions, &assets)?.balances;
    assert_eq!(
        balances.get_balance(SOL_MINT).map(|balance| balance.amount),
        Some(shielded - LOCK_AMOUNT)
    );
    let DataUtxo {
        utxo: escrow_utxo,
        data: terms,
        address: _,
    } = authority
        .decrypt_data_utxos::<EscrowTerms>(&creator.viewing_key, &transactions, &assets)?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("the creator has no open escrow"))?;
    assert_eq!(
        escrow_utxo,
        WalletUtxo {
            slot: escrow_utxo.slot,
            tx_signature: escrow_utxo.tx_signature,
            slot_index: escrow_utxo.slot_index,
            ..authority.input(&escrow_output, localnet.tree_id, escrow_utxo.leaf_index)?
        }
    );
    assert_eq!(
        terms,
        EscrowTerms {
            creator: creator_owner,
            unlock: UNLOCK_TIMESTAMP,
        }
    );

    let unlock_timestamp = terms.unlock;
    let transaction = WithdrawClient {
        private: WithdrawPrivateInputsClient {
            tx_context: context(),
            escrow: escrow_utxo,
            terms: terms.into(),
        },
        public: WithdrawPublicInputsClient {
            unlock: unlock_timestamp,
            creator_identity: creator_owner.key().identity()?,
        },
    }
    .prepare(&address, creator_pubkey)?;
    let result = xark::prover::circuit_at(circuit("withdraw")).prove(transaction.proof_inputs)?;
    let proof = compressed_proof(&result.proof).map_err(anyhow::Error::msg)?;
    let spp_proof_inputs = transaction.finalized.encrypt_with_keys(&creator)?;
    let transact =
        localnet
            .client
            .prove_transact(spp_proof_inputs, None, &ProgramOwner::nullifier_key())?;
    let (withdraw_signature, withdraw_slot) = send(
        &localnet,
        &creator,
        WithdrawInstruction {
            creator: creator_pubkey,
            tree: localnet.tree,
            proof,
            unlock_timestamp,
            transact,
        }
        .instruction()?,
    )?;
    signatures.push(("withdraw", withdraw_signature));

    let transactions = shielded_transactions(&localnet, tags()?, withdraw_slot)?;
    let balances = decrypt_spendable(&creator, &transactions, &assets)?.balances;
    assert_eq!(
        balances.get_balance(SOL_MINT).map(|balance| balance.amount),
        Some(shielded)
    );
    assert!(authority
        .decrypt_data_utxos::<EscrowTerms>(&creator.viewing_key, &transactions, &assets)?
        .is_empty());

    write_result(
        "gate",
        serde_json::json!({
            "lockAmount": LOCK_AMOUNT,
            "deposits": DEPOSITS,
            "balanceAfterEscrow": shielded - LOCK_AMOUNT,
            "balanceAfterWithdraw": shielded,
            "signatures": signatures
                .iter()
                .map(|(label, signature)| serde_json::json!({ "label": label, "signature": signature.to_string() }))
                .collect::<Vec<_>>(),
        }),
    )
}
