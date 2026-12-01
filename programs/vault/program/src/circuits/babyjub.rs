//! BabyJubjub (EIP-2494) from field operations: the twisted Edwards curve
//! a·x² + y² = 1 + d·x²·y² over the BN254 scalar field, with base point
//! Base8, which generates the prime-order subgroup.
//!
//! Scalars are below 2^250 (`SCALAR_BITS`), as key shares and reveal nonces are.

use spr_program::Field;

pub use super::babyjub_table::BASE_TABLE;

pub const A: Field = Field::from_u64(168_700);
pub const D: Field = Field::from_u64(168_696);
pub const SCALAR_BITS: usize = 250;

#[derive(Clone, Copy, Debug)]
pub struct Point {
    pub x: Field,
    pub y: Field,
}

impl Point {
    pub const IDENTITY: Point = Point { x: Field::zero(), y: Field::one() };
    pub const BASE8: Point = Point {
        x: Field::constant("5299619240641551281634865583518297030282874472190772894086521144482721001553"),
        y: Field::constant("16950150798460657717958625567821834550301663161624707787222815936182638968203"),
    };

    pub fn eq(&self, other: &Point) -> bool {
        (self.x == other.x) & (self.y == other.y)
    }

    pub fn on_curve(&self) -> bool {
        let xx = self.x * self.x;
        let yy = self.y * self.y;
        A * xx + yy == Field::one() + D * xx * yy
    }
}

/// The complete addition law (circomlib `BabyAdd`): correct for any two curve
/// points, a point with itself included, since `a` is a square and `d` is not.
pub fn add(p: &Point, q: &Point) -> Point {
    let beta = p.x * q.y;
    let gamma = p.y * q.x;
    let delta = (p.y - A * p.x) * (q.x + q.y);
    let dtau = D * (beta * gamma);
    let one = Field::one();
    Point {
        x: (beta + gamma) / (one + dtau),
        y: (delta + A * beta - gamma) / (one - dtau),
    }
}

/// `scalar`·Base8, two scalar bits at a time against `BASE_TABLE`.
pub fn mul_base(scalar: &Field) -> Point {
    let bits = scalar.to_bits::<SCALAR_BITS>();
    let one = Field::one();
    let mut acc = Point::IDENTITY;
    for (i, [p1, p2, p3]) in BASE_TABLE.iter().enumerate() {
        let (b0, b1) = (bits[2 * i], bits[2 * i + 1]);
        let both = b0 * b1;
        // The identity, p1, p2 or p3 for the window's value 0..3.
        let window = Point {
            x: b0 * p1.x + b1 * p2.x + both * (p3.x - p1.x - p2.x),
            y: one + b0 * (p1.y - one) + b1 * (p2.y - one) + both * (p3.y - p1.y - p2.y + one),
        };
        acc = add(&acc, &window);
    }
    acc
}

/// `scalar`·`p` for any curve point `p`.
pub fn mul(p: &Point, scalar: &Field) -> Point {
    mul_bits(p, &scalar.to_bits::<SCALAR_BITS>())
}

/// The scalar of little-endian `bits` times `p`, by double-and-add from the top bit.
pub fn mul_bits(p: &Point, bits: &[Field]) -> Point {
    let mut acc = Point::IDENTITY;
    for bit in bits.iter().rev() {
        acc = add(&acc, &acc);
        let sum = add(&acc, p);
        acc = Point {
            x: acc.x + *bit * (sum.x - acc.x),
            y: acc.y + *bit * (sum.y - acc.y),
        };
    }
    acc
}

/// The 32-byte compressed encoding (circomlib `packPoint`): y little-endian,
/// with the top bit of the last byte set when x > (p − 1)/2. Returned as the
/// two public field elements of bytes 0..16 and 16..32, each read big-endian.
pub fn compress(p: &Point) -> [Field; 2] {
    let y = p.y.to_bits_canonical();
    // x > (p − 1)/2 exactly when 2x wraps past p, which makes 2x mod p odd.
    let sign = (p.x + p.x).to_bits_canonical()[0];
    let mut halves = [Field::zero(); 2];
    for byte in 0..32 {
        let mut value = Field::zero();
        for bit in 0..8 {
            let index = 8 * byte + bit;
            if index < 254 {
                value = value + y[index] * Field::from_u64(1 << bit);
            }
        }
        let half = &mut halves[byte / 16];
        *half = *half * Field::from_u64(256) + value;
    }
    halves[1] = halves[1] + sign * Field::from_u64(128);
    halves
}
