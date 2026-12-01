//! Base58 (Bitcoin alphabet) with the same output as the `bs58` crate, in
//! chunks of five digits over 32-bit limbs: about ten times fewer steps on
//! the kilobyte-long instruction data a snapshot holds than digit by digit.

const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/// 58^5, below 2^30: a remainder shifted by 32 bits still fits a u64.
const CHUNK: u64 = 656_356_768;
const CHUNK_DIGITS: usize = 5;

const fn digit_values() -> [u8; 128] {
    let mut table = [0xff; 128];
    let mut index = 0;
    while index < 58 {
        table[ALPHABET[index] as usize] = index as u8;
        index += 1;
    }
    table
}
const VALUES: [u8; 128] = digit_values();

pub fn encode(input: &[u8]) -> String {
    let zeros = input.iter().take_while(|&&byte| byte == 0).count();
    let rest = &input[zeros..];
    // Big-endian 32-bit limbs of the number, the first one partial.
    let head = rest.len() % 4;
    let mut limbs: Vec<u32> = Vec::with_capacity(rest.len() / 4 + 1);
    if head > 0 {
        limbs.push(rest[..head].iter().fold(0u32, |acc, &byte| (acc << 8) | u32::from(byte)));
    }
    limbs.extend(rest[head..].chunks_exact(4).map(|chunk| u32::from_be_bytes(chunk.try_into().expect("4 bytes"))));

    let mut digits: Vec<u8> = Vec::with_capacity(rest.len() * 138 / 100 + CHUNK_DIGITS);
    let mut start = 0;
    while start < limbs.len() {
        let mut remainder = 0u64;
        for limb in &mut limbs[start..] {
            let value = (remainder << 32) | u64::from(*limb);
            *limb = (value / CHUNK) as u32;
            remainder = value % CHUNK;
        }
        while start < limbs.len() && limbs[start] == 0 {
            start += 1;
        }
        for _ in 0..CHUNK_DIGITS {
            digits.push((remainder % 58) as u8);
            remainder /= 58;
        }
    }
    while digits.last() == Some(&0) {
        digits.pop();
    }
    let mut out = String::with_capacity(zeros + digits.len());
    out.extend(std::iter::repeat('1').take(zeros));
    out.extend(digits.iter().rev().map(|&digit| ALPHABET[digit as usize] as char));
    out
}

pub fn decode(text: &str) -> Result<Vec<u8>, String> {
    let bytes = text.as_bytes();
    let zeros = bytes.iter().take_while(|&&byte| byte == b'1').count();
    // Little-endian 32-bit limbs of the number.
    let mut limbs: Vec<u32> = Vec::with_capacity(bytes.len() * 733 / 4000 + 1);
    let rest = &bytes[zeros..];
    let head = rest.len() % CHUNK_DIGITS;
    let groups = std::iter::once(&rest[..head]).filter(|group| !group.is_empty()).chain(rest[head..].chunks_exact(CHUNK_DIGITS));
    for group in groups {
        let mut value = 0u64;
        for &character in group {
            let digit = VALUES.get(character as usize).copied().filter(|&digit| digit != 0xff).ok_or_else(|| format!("{:?} is not a base58 character", character as char))?;
            value = value * 58 + u64::from(digit);
        }
        let mut carry = value;
        let factor = 58u64.pow(group.len() as u32);
        for limb in &mut limbs {
            let product = u64::from(*limb) * factor + carry;
            *limb = product as u32;
            carry = product >> 32;
        }
        while carry > 0 {
            limbs.push(carry as u32);
            carry >>= 32;
        }
    }
    let mut out = vec![0u8; zeros];
    let mut number: Vec<u8> = limbs.iter().rev().flat_map(|limb| limb.to_be_bytes()).collect();
    let leading = number.iter().take_while(|&&byte| byte == 0).count();
    number.drain(..leading);
    out.extend_from_slice(&number);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use rand::{Rng, SeedableRng};

    #[test]
    fn encode_and_decode_equal_the_bs58_crate() {
        let mut rng = rand_chacha::ChaCha20Rng::seed_from_u64(58);
        let mut cases: Vec<Vec<u8>> = vec![vec![], vec![0], vec![0, 0, 0], vec![0, 0, 1], vec![255; 64], vec![0; 32], vec![1], vec![57], vec![58]];
        for length in 0..300 {
            for _ in 0..4 {
                let mut bytes: Vec<u8> = (0..length).map(|_| rng.gen()).collect();
                let zeros = rng.gen_range(0..4usize).min(bytes.len());
                bytes[..zeros].fill(0);
                cases.push(bytes);
            }
        }
        for length in [700usize, 1232, 2880] {
            cases.push((0..length).map(|_| rng.gen()).collect());
        }
        for bytes in cases {
            let expected = bs58::encode(&bytes).into_string();
            assert_eq!(super::encode(&bytes), expected, "{bytes:?}");
            assert_eq!(super::decode(&expected).unwrap(), bytes, "{expected}");
        }
        assert!(super::decode("0OIl").is_err());
        assert!(super::decode("abc!").is_err());
    }
}
