//! Lock notes and the B2 fee through vault_universal and unshield, run natively
//! as in `circuits.rs`: every lock path, its refusals, and the treasury output.

mod support;

use support::*;

#[test]
fn unshield_charges_at_least_a_quarter_percent_to_the_treasury() {
    let recipient = [11u8; 32];
    let note = deposited(20_000, 5, 11);
    let paid = unshield(&note, recipient, 10_000, 25, 9_975).expect("the exact fee");
    assert_eq!(amounts(&paid), vec![25, 9_975]);
    assert_eq!(unshield(&note, recipient, 10_001, 26, 9_973).map(|t| amounts(&t)).expect("rounded up"), vec![26, 9_973]);
    assert!(requirement_failed(unshield(&note, recipient, 10_000, 24, 9_976)), "below 0.25%");
    assert!(requirement_failed(unshield(&note, recipient, 10_001, 25, 9_974)), "0.25% rounded down");
    assert!(unshield(&note, recipient, 10_000, 100, 9_900).is_ok(), "more than the fee");
}

const LOCKED: u64 = 10_000;

/// The claimer's output takes everything; the change is zero.
fn claim_all() -> Outputs {
    outputs(LOCKED, 0)
}

#[test]
fn a_claim_reveals_the_claimant_share_to_the_claimant_key() {
    let lock = Lock::new(0);
    let note = lock.note(LOCKED, 30);
    let spend = Universal::lock(PATH_CLAIM, &lock, &note, claim_all(), 0);
    let claimed = spend.prove().expect("claim");
    assert_eq!(amounts(&claimed), vec![LOCKED, 0]);
    let share = unmask(&spend.computed_reveal(), &secret(NONCE_SEED), &lock.claimant_key);
    assert_eq!(share, lock.claimant_share);
    assert!(mul_base(&share).eq(&Point { x: lock.terms().claimant_share_x, y: lock.terms().claimant_share_y }));
}

#[test]
fn a_claim_needs_the_code_the_share_and_its_reveal() {
    let lock = Lock::new(0);
    let note = lock.note(LOCKED, 30);
    let claim_with = |edit: &dyn Fn(&mut Universal)| {
        let mut spend = Universal::lock(PATH_CLAIM, &lock, &note, claim_all(), 0);
        edit(&mut spend);
        spend.prove()
    };
    assert!(requirement_failed(claim_with(&|s| s.code = secret(99))), "a wrong code");
    assert!(requirement_failed(claim_with(&|s| s.share = secret(99))), "a wrong share");
    assert!(requirement_failed(claim_with(&|s| s.share = lock.refunder_share)), "the refunder's share");
    let honest = Universal::lock(PATH_CLAIM, &lock, &note, claim_all(), 0).computed_reveal();
    assert!(requirement_failed(claim_with(&|s| s.reveal = Some((honest.0, honest.1 + Field::from(1u64))))), "a wrong c");
    assert!(requirement_failed(claim_with(&|s| s.reveal = Some((r_fields(9), honest.1)))), "a wrong R");
    assert!(requirement_failed(claim_with(&|s| s.b = Some(deposited(5, 6, 12)))), "a second note beside the lock");
}

#[test]
fn a_refund_opens_at_t1_pays_only_the_refund_owner_and_reveals_the_refunder_share() {
    let lock = Lock::new(25);
    let note = lock.note(LOCKED, 30);
    let refund = |slot: u64, out: Outputs| Universal::lock(PATH_REFUND, &lock, &note, out, slot);
    let to_owner = || claim_all().paying(lock.refund_owner);
    assert!(requirement_failed(refund(lock.refund_slot - 1, to_owner()).prove()), "before T1");
    let spend = refund(lock.refund_slot, to_owner());
    assert_eq!(amounts(&spend.prove().expect("refund at T1")), vec![LOCKED, 0], "no fee on a refund");
    assert_eq!(unmask(&spend.computed_reveal(), &secret(NONCE_SEED), &lock.refunder_key), lock.refunder_share);
    assert!(requirement_failed(refund(lock.refund_slot, claim_all()).prove()), "an owner other than O_r");
    assert!(requirement_failed(refund(lock.refund_slot, outputs(LOCKED - 1, 1).paying(lock.refund_owner)).prove()), "part of the value");
    let mut claimant = refund(lock.refund_slot, to_owner());
    claimant.share = lock.claimant_share;
    assert!(requirement_failed(claimant.prove()), "the claimant's share");
}

#[test]
fn a_late_claim_opens_at_t2_without_the_code_and_never_when_t2_is_zero() {
    let lock = Lock::new(0);
    let note = lock.note(LOCKED, 30);
    let late = |lock: &Lock, note: &Spend, slot: u64| {
        let mut spend = Universal::lock(PATH_LATE_CLAIM, lock, note, claim_all(), slot);
        spend.code = Field::zero();
        spend.prove()
    };
    assert!(requirement_failed(late(&lock, &note, lock.late_claim_slot - 1)), "before T2");
    assert!(late(&lock, &note, lock.late_claim_slot).is_ok(), "at T2, without w");
    let never = Lock { late_claim_slot: 0, ..lock.clone() };
    let never_note = never.note(LOCKED, 31);
    assert!(requirement_failed(late(&never, &never_note, u64::MAX)), "T2 = 0");
}

#[test]
fn an_exit_claim_pays_the_treasury_and_an_entry_claim_does_not() {
    let exit = Lock::new(25);
    let note = exit.note(LOCKED, 30);
    let claim = |out: Outputs| Universal::lock(PATH_CLAIM, &exit, &note, out, 0).prove();
    assert!(requirement_failed(claim(claim_all())), "no treasury output");
    assert!(requirement_failed(claim(outputs(LOCKED - 25, 25))), "the fee to another owner");
    assert!(requirement_failed(claim(outputs(LOCKED - 24, 24).changing(treasury()))), "below 0.25%");
    assert_eq!(amounts(&claim(outputs(LOCKED - 25, 25).changing(treasury())).expect("exit claim")), vec![LOCKED - 25, 25]);

    let entry = Lock::new(0);
    let note = entry.note(LOCKED, 31);
    assert!(Universal::lock(PATH_CLAIM, &entry, &note, claim_all(), 0).prove().is_ok(), "no fee output");

    let odd = Lock::new(10);
    let note = odd.note(LOCKED, 32);
    assert!(requirement_failed(Universal::lock(PATH_CLAIM, &odd, &note, outputs(LOCKED - 10, 10).changing(treasury()), 0).prove()), "a fee other than 0 or 25");
}

#[test]
fn transfer_cannot_spend_a_lock_note() {
    let lock = Lock::new(0);
    let note = lock.note(LOCKED, 30);
    for secret in [Field::zero(), lock.claimant_share, lock.code] {
        let spend = Spend { secret, ..note.clone() };
        assert!(requirement_failed(transfer(&[spend], &claim_all())));
    }
}

#[test]
fn every_path_has_the_same_shape() {
    let lock = Lock::new(25);
    let note = lock.note(LOCKED, 30);
    let a = deposited(LOCKED, 5, 11);
    let transactions = [
        transfer(std::slice::from_ref(&a), &claim_all()).expect("transfer"),
        Universal::lock(PATH_CLAIM, &lock, &note, outputs(LOCKED - 25, 25).changing(treasury()), 0).prove().expect("claim"),
        Universal::lock(PATH_LATE_CLAIM, &lock, &note, outputs(LOCKED - 25, 25).changing(treasury()), lock.late_claim_slot).prove().expect("late"),
        Universal::lock(PATH_REFUND, &lock, &note, claim_all().paying(lock.refund_owner), lock.refund_slot).prove().expect("refund"),
    ];
    for transaction in &transactions {
        assert_eq!(transaction.finalized.input_utxos().len(), 2);
        assert_eq!(transaction.finalized.output_utxos().len(), 2);
        assert!(all_vault_owned(transaction));
        assert!(transaction.finalized.interface_transfers().is_empty());
    }
}

#[test]
fn config_pda_and_bump() {
    use solana_pubkey::Pubkey;
    use vault_program::config::{CONFIG_BUMP, CONFIG_PDA, CONFIG_SEED};
    let program = Pubkey::new_from_array(*vault_program::ID.as_array());
    let (pda, bump) = Pubkey::find_program_address(&[CONFIG_SEED], &program);
    assert_eq!(pda.to_bytes(), *CONFIG_PDA.as_array(), "CONFIG_PDA should be {pda}");
    assert_eq!(bump, CONFIG_BUMP, "CONFIG_BUMP should be {bump}");
}

#[test]
fn program_data_address() {
    use solana_pubkey::Pubkey;
    use vault_program::config::PROGRAM_DATA;
    let program = Pubkey::new_from_array(*vault_program::ID.as_array());
    let loader = Pubkey::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
    let (address, _) = Pubkey::find_program_address(&[program.as_ref()], &loader);
    assert_eq!(address.to_bytes(), *PROGRAM_DATA.as_array(), "PROGRAM_DATA should be {address}");
}
