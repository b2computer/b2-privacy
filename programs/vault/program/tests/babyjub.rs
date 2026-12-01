//! The BabyJubjub gadget against the EIP-2494 test vectors, run natively.

use spr_program::Field;
use vault_program::circuits::babyjub::{add, compress, mul, mul_base, mul_bits, Point, BASE_TABLE};

fn point(x: &str, y: &str) -> Point {
    Point { x: Field::constant(x), y: Field::constant(y) }
}

fn assert_point(actual: Point, expected: Point) {
    assert!(actual.eq(&expected), "{actual:?} != {expected:?}");
}

/// EIP-2494's generator G, of order 8·l.
fn generator() -> Point {
    point(
        "995203441582195749578291179787384436505546430278305826713579947235728471134",
        "5472060717959818805561601436314318772137091100104008585924551046643952123905",
    )
}

fn p1() -> Point {
    point(
        "17777552123799933955779906779655732241715742912184938656739573121738514868268",
        "2626589144620713026669568689430873010625803728049924121243784502389097019475",
    )
}

fn p2() -> Point {
    point(
        "16540640123574156134436876038791482806971768689494387082833631921987005038935",
        "20819045374670962167435360035096875258406992893633759881276124905556507972311",
    )
}

fn doubled_p1() -> Point {
    point(
        "6890855772600357754907169075114257697580319025794532037257385534741338397365",
        "4338620300185947561074059802482547481416142213883829469920100239455078257889",
    )
}

#[test]
fn base8_is_eight_times_the_generator() {
    assert!(generator().on_curve());
    assert!(Point::BASE8.on_curve());
    assert_point(mul(&generator(), &Field::from_u64(8)), Point::BASE8);
}

#[test]
fn point_addition_matches_eip_2494() {
    assert!(p1().on_curve() && p2().on_curve());
    assert_point(
        add(&p1(), &p2()),
        point(
            "7916061937171219682591368294088513039687205273691143098332585753343424131937",
            "14035240266687799601661095864649209771790948434046947201833777492504781204499",
        ),
    );
    assert_point(add(&p1(), &p1()), doubled_p1());
    assert_point(add(&p1(), &Point::IDENTITY), p1());
}

#[test]
fn scalar_multiplication_matches_eip_2494() {
    assert_point(mul(&p1(), &Field::from_u64(3)), add(&add(&p1(), &p1()), &p1()));
    // A 253-bit scalar.
    let k = Field::constant("14035240266687799601661095864649209771790948434046947201833777492504781204499");
    assert_point(
        mul_bits(&p1(), &k.to_bits::<253>()),
        point(
            "17070357974431721403481313912716834497662307308519659060910483826664480189605",
            "4014745322800118607127020275658861516666525056516280575712425373174125159339",
        ),
    );
    // A 254-bit scalar, as 2^253 + (k − 2^253).
    let k = Field::constant("20819045374670962167435360035096875258406992893633759881276124905556507972311");
    let top = Field::from_u64(2).pow(253);
    let mut high = doubled_p1();
    for _ in 0..253 {
        high = add(&high, &high);
    }
    assert_point(
        add(&high, &mul_bits(&doubled_p1(), &(k - top).to_bits::<253>())),
        point(
            "13563888653650925984868671744672725781658357821216877865297235725727006259983",
            "8442587202676550862664528699803615547505326611544120184665036919364004251662",
        ),
    );
}

#[test]
fn the_fixed_base_table_and_multiplication_agree_with_addition() {
    let mut base = Point::BASE8;
    for window in BASE_TABLE.iter() {
        let two = add(&base, &base);
        assert_point(window[0], base);
        assert_point(window[1], two);
        assert_point(window[2], add(&two, &base));
        base = add(&two, &two);
    }
    for scalar in [
        Field::from_u64(1),
        Field::from_u64(0xdead_beef),
        Field::constant("1809251394333065553493296640760748560207343510400633813116524750123642650623"),
    ] {
        assert_point(mul_base(&scalar), mul(&Point::BASE8, &scalar));
    }
    assert_point(mul_base(&Field::zero()), Point::IDENTITY);
}

#[test]
fn compression_is_circomlib_pack_point() {
    let halves = |lo: &str, hi: &str| [Field::constant(lo), Field::constant(hi)];
    // Base8: x below (p − 1)/2, so no sign bit.
    assert_eq!(
        compress(&Point::BASE8),
        halves("185412651963456449725664220645209530620", "316322103704035392564112245425106483493")
    );
    // P1: x above (p − 1)/2, so the top bit of byte 31 is set.
    assert_eq!(
        compress(&p1()),
        halves("111281931679424559775632999030286641074", "327788347038266765017091407018351709829")
    );
}
