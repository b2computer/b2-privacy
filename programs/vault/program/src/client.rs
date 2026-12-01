// Modified from zolana sdk-tests/timelock-escrow/program/src/client.rs at
// cli-v0.10.0 (Apache-2.0): deposit, release and transfer instructions, a
// separate fee payer for the deposit, and the vault PDA as the CPI signer.

use pinocchio::Address;
use solana_instruction::{AccountMeta, Instruction};
use spr_interface::instruction::instruction_data::transact::TransactIxData;
use spr_program::{instruction::Transact, CompressedProof};

use crate::{
    config::CONFIG_PDA,
    instructions::{deposit::DepositArgs, release::ReleaseArgs, transfer::TransferArgs},
    tag, ID, VAULT_BUMP, VAULT_PDA,
};

pub struct DepositInstruction {
    /// Owner of the spent UTXOs; signs.
    pub depositor: Address,
    /// Fee payer and SPP `payer`.
    pub payer: Address,
    pub tree: Address,
    pub proof: CompressedProof,
    pub viewing_pubkey: [u8; 33],
    pub transact: TransactIxData,
}

impl DepositInstruction {
    pub fn instruction(self) -> Result<Instruction, wincode::Error> {
        ProgramTransact {
            tag: tag::DEPOSIT,
            args: wincode::serialize(&DepositArgs {
                proof: self.proof,
                viewing_pubkey: self.viewing_pubkey,
                vault_bump: VAULT_BUMP,
            })?,
            accounts: vec![AccountMeta::new_readonly(self.depositor, true)],
            // The depositor owns the spent inputs, so the SPP proof binds it
            // as an owner signer ahead of the vault PDA.
            owner_signers: vec![self.depositor],
            payer: self.payer,
            tree: self.tree,
        }
        .instruction(self.transact)
    }
}

/// A release or a transfer: the sponsor is the only signer, fee payer and SPP `payer`.
pub struct SponsoredInstruction {
    pub sponsor: Address,
    pub tree: Address,
    pub proof: CompressedProof,
    pub transact: TransactIxData,
}

impl SponsoredInstruction {
    pub fn release(self) -> Result<Instruction, wincode::Error> {
        let args = wincode::serialize(&ReleaseArgs {
            proof: self.proof,
            vault_bump: VAULT_BUMP,
        })?;
        let own = vec![AccountMeta::new(self.sponsor, true)];
        self.instruction(tag::RELEASE, args, own)
    }

    /// A vault_universal transfer: the config account follows the sponsor.
    pub fn transfer(self, reveal: [u8; 64], slot_bound: u64) -> Result<Instruction, wincode::Error> {
        let args = wincode::serialize(&TransferArgs {
            proof: self.proof,
            vault_bump: VAULT_BUMP,
            reveal,
            slot_bound,
        })?;
        let own = vec![AccountMeta::new(self.sponsor, true), AccountMeta::new_readonly(CONFIG_PDA, false)];
        self.instruction(tag::TRANSFER, args, own)
    }

    fn instruction(self, tag: u8, args: Vec<u8>, accounts: Vec<AccountMeta>) -> Result<Instruction, wincode::Error> {
        ProgramTransact {
            tag,
            args,
            accounts,
            owner_signers: Vec::new(),
            payer: self.sponsor,
            tree: self.tree,
        }
        .instruction(self.transact)
    }
}

struct ProgramTransact {
    tag: u8,
    args: Vec<u8>,
    accounts: Vec<AccountMeta>,
    owner_signers: Vec<Address>,
    payer: Address,
    tree: Address,
}

impl ProgramTransact {
    fn instruction(self, data: TransactIxData) -> Result<Instruction, wincode::Error> {
        let Self {
            tag,
            args,
            mut accounts,
            owner_signers,
            payer,
            tree,
        } = self;
        let transact_data = data.serialize()?;
        let transact = Transact {
            payer,
            input_trees: vec![tree],
            output_tree: tree,
            owner_signers,
            interface_transfer_accounts: Vec::new(),
            data,
        };
        accounts.extend(transact.cpi_accounts(&[VAULT_PDA]));
        let mut instruction_data = vec![tag];
        instruction_data.extend(args);
        instruction_data.extend(transact_data);
        Ok(Instruction {
            program_id: ID,
            accounts,
            data: instruction_data,
        })
    }
}
