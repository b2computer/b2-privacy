import { getNullifierPdaAddress } from "@heliuslabs/spr/addresses";
import { getBase58Encoder } from "@solana/kit";
import { B2Keys, type B2Connection, type B2Wallet, type FoundVaultUtxo } from "b2-core";
import { encodings } from "../helpers/request-kinds.js";

/** A wallet value and every encoding a request could carry it in. */
export interface Needle {
  readonly name: string;
  readonly forms: readonly string[];
}

/** Every key, address and secret a seed derives, up to index `through` (milestone 8 test 3's list). */
export async function seedNeedles(label: string, mnemonic: string, wallet: B2Wallet, through = 30): Promise<Needle[]> {
  const keys = await B2Keys.fromMnemonic(mnemonic);
  const needles: Needle[] = [];
  try {
    const key = await wallet.addressKey();
    needles.push({ name: `${label} address`, forms: [await wallet.address()] });
    needles.push({ name: `${label} address viewing key`, forms: [...encodings(key.viewingPublicKey), ...encodings(key.viewingPublicKey.subarray(1))] });
    needles.push({ name: `${label} address claim`, forms: encodings(key.claim) });
    needles.push({ name: `${label} address view material`, forms: encodings(keys.addressViewMaterial()) });
    needles.push({ name: `${label} address secret`, forms: encodings(keys.addressSecret()) });
    for (let index = 0; index <= through; index++) {
      const keypair = index === 0 ? keys.mainKeypair() : keys.receiveKeypair(index);
      needles.push({ name: `${label} Solana address i=${index}`, forms: [keys.solanaAddress(index)] });
      needles.push({ name: `${label} viewing key i=${index}`, forms: encodings(keypair.viewingPublicKey().toBytes()) });
      needles.push({ name: `${label} viewing secret i=${index}`, forms: encodings(keypair.viewingKey().secretBytes()) });
      if (index > 0) needles.push({ name: `${label} vault secret i=${index}`, forms: encodings(keys.vaultSecret(index)) });
    }
    needles.push({ name: `${label} mnemonic`, forms: [mnemonic, mnemonic.split(" ").slice(0, 4).join(" ")] });
  } finally {
    keys.destroy();
  }
  return needles;
}

/** The values of a coin a request must not name: commitment, leaf index, nullifier and its PDA, R and one-time key. */
export async function coinNeedles(conn: B2Connection, utxo: FoundVaultUtxo): Promise<Needle[]> {
  const pda = await getNullifierPdaAddress(conn.client.tree, utxo.nullifier);
  return [
    { name: `leaf ${utxo.leafIndex} (UTXO hash)`, forms: encodings(utxo.utxoHash) },
    { name: `nullifier of leaf ${utxo.leafIndex}`, forms: encodings(utxo.nullifier) },
    { name: `nullifier PDA of leaf ${utxo.leafIndex}`, forms: [pda, ...encodings(new Uint8Array(getBase58Encoder().encode(pda)))] },
    { name: `R of leaf ${utxo.leafIndex}`, forms: encodings(utxo.r) },
    { name: `one-time key of leaf ${utxo.leafIndex}`, forms: encodings(utxo.onetimeKey) },
    { name: `leaf index ${utxo.leafIndex}`, forms: [`"leafIndex":${utxo.leafIndex}`, `"leafIndex":"${utxo.leafIndex}"`, `"leaf_index":${utxo.leafIndex}`, `"leafIndices":[${utxo.leafIndex}]`] },
  ];
}

export function found(text: string, needles: readonly Needle[]): string[] {
  return needles.filter((needle) => needle.forms.some((form) => form.length > 0 && text.includes(form))).map((needle) => needle.name);
}
