//! Sine and cosine that give the same bits everywhere.
//!
//! A turned part's coordinates go through sin and cos, and the last digit of
//! those differs between maths libraries (Rust's and a JavaScript engine's
//! disagree on about one angle in a hundred). To make a nest reproducible on
//! any platform, the crate uses this one routine: fdlibm's, written out in
//! basic arithmetic, which every IEEE 754 machine rounds the same way (and
//! whose values are those of V8's Math.sin and Math.cos). Angles beyond about 2^19 * pi/2
//! fall back to the platform's functions; no nest has one.

const HALF: f64 = 0.5;
const S1: f64 = -1.66666666666666324348e-01;
const S2: f64 = 8.33333333332248946124e-03;
const S3: f64 = -1.98412698298579493134e-04;
const S4: f64 = 2.75573137070700676789e-06;
const S5: f64 = -2.50507602534068634195e-08;
const S6: f64 = 1.58969099521155010221e-10;
const C1: f64 = 4.16666666666666019037e-02;
const C2: f64 = -1.38888888888741095749e-03;
const C3: f64 = 2.48015872894767294178e-05;
const C4: f64 = -2.75573143513906633035e-07;
const C5: f64 = 2.08757232129817482790e-09;
const C6: f64 = -1.13596475577881948265e-11;
const INVPIO2: f64 = 6.36619772367581382433e-01;
const PIO2_1: f64 = 1.57079632673412561417e+00;
const PIO2_1T: f64 = 6.07710050650619224932e-11;
const PIO2_2: f64 = 6.07710050630396597660e-11;
const PIO2_2T: f64 = 2.02226624879595063154e-21;
const PIO2_3: f64 = 2.02226624871116645580e-21;
const PIO2_3T: f64 = 8.47842766036889956997e-32;

/// The upper 32 bits of a double.
#[inline]
fn high(x: f64) -> u32 {
    (x.to_bits() >> 32) as u32
}

/// sin(x + y) for |x| <= pi/4; y is the tail of x (used when `tail`).
fn kernel_sin(x: f64, y: f64, tail: bool) -> f64 {
    let ix = high(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 && (x as i32) == 0 {
        return x;
    }
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if !tail {
        x + v * (S1 + z * r)
    } else {
        x - ((z * (HALF * y - v * r) - y) - v * S1)
    }
}

/// cos(x + y) for |x| <= pi/4; y is the tail of x.
fn kernel_cos(x: f64, y: f64) -> f64 {
    let ix = high(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 && (x as i32) == 0 {
        return 1.0;
    }
    let z = x * x;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if ix < 0x3fd3_3333 {
        1.0 - (0.5 * z - (z * r - x * y))
    } else {
        let qx = if ix > 0x3fe9_0000 { 0.28125 } else { f64::from_bits(((ix - 0x0020_0000) as u64) << 32) };
        let hz = 0.5 * z - qx;
        let a = 1.0 - qx;
        a - (hz - (z * r - x * y))
    }
}

/// x = n * pi/2 + (y0 + y1) with |y0 + y1| <= pi/4: returns (n, y0, y1), or
/// None where x is too large for this routine.
fn rem_pio2(x: f64) -> Option<(i32, f64, f64)> {
    let hx = high(x);
    let ix = hx & 0x7fff_ffff;
    let negative = (hx >> 31) != 0;
    if ix <= 0x3fe9_21fb {
        return Some((0, x, 0.0));
    }
    if ix < 0x4002_d97c {
        // |x| < 3pi/4: n is +-1.
        if !negative {
            let mut z = x - PIO2_1;
            if ix != 0x3ff9_21fb {
                let y0 = z - PIO2_1T;
                return Some((1, y0, (z - y0) - PIO2_1T));
            }
            z -= PIO2_2;
            let y0 = z - PIO2_2T;
            return Some((1, y0, (z - y0) - PIO2_2T));
        }
        let mut z = x + PIO2_1;
        if ix != 0x3ff9_21fb {
            let y0 = z + PIO2_1T;
            return Some((-1, y0, (z - y0) + PIO2_1T));
        }
        z += PIO2_2;
        let y0 = z + PIO2_2T;
        return Some((-1, y0, (z - y0) + PIO2_2T));
    }
    if ix > 0x4139_21fb {
        return None;
    }
    let t = x.abs();
    let n = (t * INVPIO2 + HALF) as i32;
    let f = n as f64;
    let mut r = t - f * PIO2_1;
    let mut w = f * PIO2_1T;
    let j = (ix >> 20) as i32;
    let mut y0 = r - w;
    let mut i = j - ((high(y0) >> 20) & 0x7ff) as i32;
    if i > 16 {
        // The first subtraction cancelled too much: take pi/2 to more digits.
        let t = r;
        w = f * PIO2_2;
        r = t - w;
        w = f * PIO2_2T - ((t - r) - w);
        y0 = r - w;
        i = j - ((high(y0) >> 20) & 0x7ff) as i32;
        if i > 49 {
            let t = r;
            w = f * PIO2_3;
            r = t - w;
            w = f * PIO2_3T - ((t - r) - w);
            y0 = r - w;
        }
    }
    let y1 = (r - y0) - w;
    if negative {
        Some((-n, -y0, -y1))
    } else {
        Some((n, y0, y1))
    }
}

pub fn sin(x: f64) -> f64 {
    let ix = high(x) & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return kernel_sin(x, 0.0, false);
    }
    if ix >= 0x7ff0_0000 {
        return f64::NAN;
    }
    match rem_pio2(x) {
        None => x.sin(),
        Some((n, y0, y1)) => match n & 3 {
            0 => kernel_sin(y0, y1, true),
            1 => kernel_cos(y0, y1),
            2 => -kernel_sin(y0, y1, true),
            _ => -kernel_cos(y0, y1),
        },
    }
}

pub fn cos(x: f64) -> f64 {
    let ix = high(x) & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return kernel_cos(x, 0.0);
    }
    if ix >= 0x7ff0_0000 {
        return f64::NAN;
    }
    match rem_pio2(x) {
        None => x.cos(),
        Some((n, y0, y1)) => match n & 3 {
            0 => kernel_cos(y0, y1),
            1 => -kernel_sin(y0, y1, true),
            2 => -kernel_cos(y0, y1),
            _ => kernel_sin(y0, y1, true),
        },
    }
}
