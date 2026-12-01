//! The vault circuits run natively through their generated clients: no
//! localnet, no proofs. A failed requirement is the error a prover would hit.

mod support;

use support::*;

#[test]
fn deposit_outputs_change_and_one_vault_utxo_owned_by_the_vault() {
    let (depositor, recipient) = (keypair(1), keypair(2));
    let transaction = deposit(&depositor, &recipient, 1_000, 400, &secret(9)).expect("deposit");
    let outputs = transaction.finalized.output_utxos();
    assert_eq!(outputs[deposit::slot::VAULT].amount, 400);
    assert_eq!(outputs[deposit::slot::CHANGE].amount, 600);
    assert_eq!(
        outputs[deposit::slot::VAULT].owner_tag,
        Some(vault_authority().confidential_view_tag()),
        "the vault UTXO is tagged with the vault PDA"
    );
}

#[test]
fn a_deposit_keeps_a_zero_change() {
    let transaction = deposit(&keypair(1), &keypair(2), 500, 500, &secret(9)).expect("deposit");
    let outputs = transaction.finalized.output_utxos();
    assert_eq!(amounts(&transaction), vec![0, 500]);
    assert!(!outputs[deposit::slot::CHANGE].compact, "the zero change is a real output");
}

#[test]
fn a_zero_amount_deposit_fails_the_circuit() {
    assert!(requirement_failed(deposit(&keypair(1), &keypair(2), 1_000, 0, &secret(9))));
}

#[test]
fn release_pays_out_and_keeps_the_rest_as_change() {
    let input = deposited(250, 5, 11);
    let recipient = keypair(4);

    let partial = release(&input, &recipient, 100, 150).expect("partial release");
    assert_eq!(amounts(&partial), vec![100, 150]);
    let outputs = partial.finalized.output_utxos();
    assert_eq!(outputs[release_ix::slot::PAYOUT].owner_tag, Some(recipient.shielded_address().unwrap().confidential_view_tag().unwrap()));
    assert_eq!(outputs[release_ix::slot::CHANGE].owner_tag, Some(vault_authority().confidential_view_tag()));

    let full = release(&input, &recipient, 250, 0).expect("full release");
    assert_eq!(amounts(&full), vec![250, 0]);
    assert!(!full.finalized.output_utxos()[release_ix::slot::CHANGE].compact, "a zero change is a real output");

    // The change is spendable: a release of the partial release's change.
    let change = vault_output(&partial, release_ix::slot::CHANGE, 12, secret(42));
    assert_eq!(amounts(&release(&change, &recipient, 150, 0).expect("release the change")), vec![150, 0]);
}

#[test]
fn release_refusals() {
    let input = deposited(250, 5, 11);
    let recipient = keypair(4);
    assert!(requirement_failed(release(&input, &recipient, 100, 151)), "outputs exceed the input by one");
    assert!(requirement_failed(release(&input, &recipient, 100, 149)), "outputs below the input");
    assert!(requirement_failed(release(&input, &recipient, 0, 250)), "a zero payout");
    assert!(requirement_failed(release(&input, &recipient, 251, 0)), "a payout above the input");
    assert!(requirement_failed(release(&Spend { secret: secret(6), ..input.clone() }, &recipient, 250, 0)), "wrong secret");
    let forged = Spend { claim: claim(&secret(6)).unwrap(), secret: secret(6), ..input.clone() };
    assert!(release(&forged, &recipient, 250, 0).is_err(), "terms that do not match the committed data hash");
    let not_vault = Spend { utxo: token_input(&recipient, 250, 12), ..input };
    assert!(release(&not_vault, &recipient, 250, 0).is_err(), "a UTXO not owned by the vault");
}

#[test]
fn a_one_note_transfer_pays_and_changes_inside_the_vault() {
    let input = deposited(250, 5, 11);
    let paid = transfer(std::slice::from_ref(&input), &outputs(100, 150)).expect("transfer");
    assert_eq!(amounts(&paid), vec![100, 150]);
    assert!(all_vault_owned(&paid), "payment and change are vault UTXOs");
    let inputs = paid.finalized.input_utxos();
    assert_eq!(inputs.len(), 2, "the second slot holds an SPR dummy");
    assert!(inputs[1].is_dummy());

    let zero = transfer(std::slice::from_ref(&input), &outputs(0, 250)).expect("zero payment");
    assert_eq!(amounts(&zero), vec![0, 250]);
    assert!(all_vault_owned(&zero), "a zero payment is a real output");

    // The payment is spendable with the recipient's secret.
    let payment = vault_output(&paid, transfer_ix::slot::PAYMENT, 20, secret(40));
    assert_eq!(amounts(&transfer(&[payment], &outputs(60, 40)).expect("spend the payment")), vec![60, 40]);
}

#[test]
fn one_note_transfer_refusals() {
    let input = deposited(250, 5, 11);
    let one = std::slice::from_ref(&input);
    assert!(requirement_failed(transfer(one, &outputs(100, 151))), "outputs exceed the input by one lamport");
    assert!(requirement_failed(transfer(one, &outputs(100, 149))), "outputs below the input");
    assert!(requirement_failed(transfer(one, &outputs(251, 0))), "a payment above the input");
    assert!(requirement_failed(transfer(&[Spend { secret: secret(6), ..input.clone() }], &outputs(100, 150))), "wrong secret");
    let not_vault = Spend { utxo: token_input(&keypair(4), 250, 12), ..input };
    assert!(transfer(&[not_vault], &outputs(100, 150)).is_err(), "a UTXO not owned by the vault");
}

#[test]
fn a_two_note_transfer_merges_them() {
    let (a, b) = (deposited(200, 5, 11), deposited(300, 6, 12));
    let merged = transfer(&[a.clone(), b.clone()], &outputs(450, 50)).expect("merge");
    assert_eq!(amounts(&merged), vec![450, 50]);
    assert!(all_vault_owned(&merged));
    assert_eq!(merged.finalized.input_utxos().len(), 2);
}

#[test]
fn two_note_transfer_refusals() {
    let (a, b) = (deposited(200, 5, 11), deposited(300, 6, 12));
    let wrong = |spend: &Spend| Spend { secret: secret(7), ..spend.clone() };
    assert!(requirement_failed(transfer(&[wrong(&a), b.clone()], &outputs(450, 50))), "wrong secret on the first input");
    assert!(requirement_failed(transfer(&[a.clone(), wrong(&b)], &outputs(450, 50))), "wrong secret on the second input");
    assert!(requirement_failed(transfer(&[a.clone(), b.clone()], &outputs(450, 51))), "outputs exceed the inputs by one lamport");
    assert!(requirement_failed(transfer(&[a.clone(), a.clone()], &outputs(300, 100))), "the same UTXO as both inputs");
}

#[test]
fn shield_deposits_a_public_amount_into_a_vault_utxo_behind_a_reserved_address() {
    let source = [9u8; 32];
    for (asset, settled) in [
        (Mint::SOL, SettlementTransfer::Sol { is_deposit: true, amount: 700, user_sol_account: SolanaAddress::new_from_array(source) }),
        (token(7), SettlementTransfer::Spl { mint: token(7).asset, is_deposit: true, amount: 700, user_spl_token: SolanaAddress::new_from_array(source) }),
    ] {
        let shielded = shield(asset, source, 700).expect("shield");
        assert_eq!(amounts(&shielded), vec![0, 700], "a zero-value output, then the deposit");
        assert!(all_vault_owned(&shielded));
        assert!(shielded.finalized.output_utxos().iter().all(|output| output.asset == asset), "both outputs carry the deposited asset");
        assert_eq!(shielded.finalized.interface_transfers(), &[settled]);
        assert_eq!(shielded.finalized.input_utxos().len(), 1, "one input: the reserved address");
    }
    assert!(requirement_failed(shield(token(7), source, 0)), "a zero shield");
}

#[test]
fn unshield_pays_a_public_account_and_keeps_the_change() {
    let recipient = [11u8; 32];
    let sol = deposited(250, 5, 11);
    let paid = unshield(&sol, recipient, 100, 1, 149).expect("unshield SOL");
    assert_eq!(amounts(&paid), vec![1, 149], "the fee, then the change");
    assert!(all_vault_owned(&paid));
    assert_eq!(
        paid.finalized.interface_transfers(),
        &[SettlementTransfer::Sol { is_deposit: false, amount: 100, user_sol_account: SolanaAddress::new_from_array(recipient) }]
    );
    let a = deposited_of(token(7), 250, 5, 11);
    let paid = unshield(&a, recipient, 249, 1, 0).expect("unshield a token in full");
    assert_eq!(
        paid.finalized.interface_transfers(),
        &[SettlementTransfer::Spl { mint: token(7).asset, is_deposit: false, amount: 249, user_spl_token: SolanaAddress::new_from_array(recipient) }],
        "the payout is in the spent asset"
    );
    assert!(paid.finalized.output_utxos().iter().all(|output| output.asset == token(7)), "fee output and change carry the spent asset");
    assert!(requirement_failed(unshield(&sol, recipient, 250, 0, 0)), "no fee");
    assert!(requirement_failed(unshield(&sol, recipient, 249, 1, 1)), "outputs exceed the input");
    assert!(requirement_failed(unshield(&sol, recipient, 0, 1, 249)), "a zero payout");
    assert!(requirement_failed(unshield(&sol, recipient, 100, 1, 150)), "outputs exceed the input");
}

#[test]
fn one_transaction_moves_one_asset() {
    let (a, sol) = (deposited_of(token(7), 200, 5, 11), deposited(300, 6, 12));
    assert!(requirement_failed(transfer(&[a.clone(), sol.clone()], &outputs(450, 50))), "a token and SOL as two inputs");
    let paid = transfer(std::slice::from_ref(&a), &outputs(150, 50)).expect("a token transfer");
    assert!(paid.finalized.output_utxos().iter().all(|output| output.asset == token(7)), "payment and change carry the input's asset");
    assert!(paid.finalized.interface_transfers().is_empty(), "a transfer has no public leg");
}

#[test]
fn error_codes_are_stable() {
    for (got, want) in [
        (VaultError::ProofVerificationFailed as u32, 9000),
        (VaultError::InvalidInstructionData as u32, 9001),
        (VaultError::InvalidShieldedPoolProgram as u32, 9002),
        (VaultError::MissingVaultAuthority as u32, 9003),
        (VaultError::HashingFailed as u32, 9004),
        (VaultError::WrongTree as u32, 9005),
        (VaultError::WrongVaultBump as u32, 9006),
        (VaultError::UnexpectedSigner as u32, 9007),
        (VaultError::UnexpectedAccounts as u32, 9008),
        (VaultError::UnsupportedTransaction as u32, 9009),
        (VaultError::UnsupportedTokenProgram as u32, 9010),
    ] {
        assert_eq!(got, want, "error code drifted");
    }
}
