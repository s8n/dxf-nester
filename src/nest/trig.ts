// Sine and cosine that give the same bits everywhere.
//
// A turned part's coordinates go through sin and cos, and the last digit of
// those differs between maths libraries: Math.sin in one browser, in another,
// and Rust's disagree on about one angle in a hundred. To make a nest
// reproducible on any platform, and identical between this engine and the Rust
// one (nest-core/src/trig.rs), both use this one routine: fdlibm's, written
// out in basic arithmetic, which every IEEE 754 machine rounds the same way.
// Angles beyond about 2^19 * pi/2 fall back to Math.sin / Math.cos; no nest
// has one.

const S1 = -1.66666666666666324348e-1
const S2 = 8.33333333332248946124e-3
const S3 = -1.98412698298579493134e-4
const S4 = 2.75573137070700676789e-6
const S5 = -2.50507602534068634195e-8
const S6 = 1.58969099521155010221e-10
const C1 = 4.16666666666666019037e-2
const C2 = -1.38888888888741095749e-3
const C3 = 2.48015872894767294178e-5
const C4 = -2.75573143513906633035e-7
const C5 = 2.0875723212981748279e-9
const C6 = -1.13596475577881948265e-11
const INVPIO2 = 6.36619772367581382433e-1
const PIO2_1 = 1.57079632673412561417
const PIO2_1T = 6.07710050650619224932e-11
const PIO2_2 = 6.0771005063039659766e-11
const PIO2_2T = 2.02226624879595063154e-21
const PIO2_3 = 2.0222662487111664558e-21
const PIO2_3T = 8.47842766036889956997e-32

const bits = new DataView(new ArrayBuffer(8))

/** The upper 32 bits of a double. */
function high(x: number): number {
  bits.setFloat64(0, x)
  return bits.getUint32(0)
}

/** The double whose upper 32 bits are `hi` and whose lower 32 are zero. */
function fromHigh(hi: number): number {
  bits.setUint32(0, hi)
  bits.setUint32(4, 0)
  return bits.getFloat64(0)
}

/** sin(x + y) for |x| <= pi/4; y is the tail of x (used when `tail`). */
function kernelSin(x: number, y: number, tail: boolean): number {
  const ix = high(x) & 0x7fffffff
  if (ix < 0x3e400000 && Math.trunc(x) === 0) return x
  const z = x * x
  const v = z * x
  const r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)))
  if (!tail) return x + v * (S1 + z * r)
  return x - (z * (0.5 * y - v * r) - y - v * S1)
}

/** cos(x + y) for |x| <= pi/4; y is the tail of x. */
function kernelCos(x: number, y: number): number {
  const ix = high(x) & 0x7fffffff
  if (ix < 0x3e400000 && Math.trunc(x) === 0) return 1
  const z = x * x
  const r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))))
  if (ix < 0x3fd33333) return 1 - (0.5 * z - (z * r - x * y))
  const qx = ix > 0x3fe90000 ? 0.28125 : fromHigh(ix - 0x00200000)
  const hz = 0.5 * z - qx
  const a = 1 - qx
  return a - (hz - (z * r - x * y))
}

// remPio2() result: x = n * pi/2 + (y0 + y1) with |y0 + y1| <= pi/4.
let y0 = 0
let y1 = 0

/** Returns n (see y0, y1), or null where x is too large for this routine. */
function remPio2(x: number): number | null {
  const hx = high(x)
  const ix = hx & 0x7fffffff
  const negative = hx >>> 31 !== 0
  if (ix <= 0x3fe921fb) {
    y0 = x
    y1 = 0
    return 0
  }
  if (ix < 0x4002d97c) {
    // |x| < 3pi/4: n is +-1.
    if (!negative) {
      let z = x - PIO2_1
      if (ix !== 0x3ff921fb) {
        y0 = z - PIO2_1T
        y1 = z - y0 - PIO2_1T
      } else {
        z -= PIO2_2
        y0 = z - PIO2_2T
        y1 = z - y0 - PIO2_2T
      }
      return 1
    }
    let z = x + PIO2_1
    if (ix !== 0x3ff921fb) {
      y0 = z + PIO2_1T
      y1 = z - y0 + PIO2_1T
    } else {
      z += PIO2_2
      y0 = z + PIO2_2T
      y1 = z - y0 + PIO2_2T
    }
    return -1
  }
  if (ix > 0x413921fb) return null
  const t = Math.abs(x)
  const n = Math.trunc(t * INVPIO2 + 0.5)
  let r = t - n * PIO2_1
  let w = n * PIO2_1T
  const j = ix >>> 20
  y0 = r - w
  let i = j - ((high(y0) >>> 20) & 0x7ff)
  if (i > 16) {
    // The first subtraction cancelled too much: take pi/2 to more digits.
    const t2 = r
    w = n * PIO2_2
    r = t2 - w
    w = n * PIO2_2T - (t2 - r - w)
    y0 = r - w
    i = j - ((high(y0) >>> 20) & 0x7ff)
    if (i > 49) {
      const t3 = r
      w = n * PIO2_3
      r = t3 - w
      w = n * PIO2_3T - (t3 - r - w)
      y0 = r - w
    }
  }
  y1 = r - y0 - w
  if (negative) {
    y0 = -y0
    y1 = -y1
    return -n
  }
  return n
}

export function sin(x: number): number {
  const ix = high(x) & 0x7fffffff
  if (ix <= 0x3fe921fb) return kernelSin(x, 0, false)
  if (ix >= 0x7ff00000) return NaN
  const n = remPio2(x)
  if (n === null) return Math.sin(x)
  switch (n & 3) {
    case 0:
      return kernelSin(y0, y1, true)
    case 1:
      return kernelCos(y0, y1)
    case 2:
      return -kernelSin(y0, y1, true)
    default:
      return -kernelCos(y0, y1)
  }
}

export function cos(x: number): number {
  const ix = high(x) & 0x7fffffff
  if (ix <= 0x3fe921fb) return kernelCos(x, 0)
  if (ix >= 0x7ff00000) return NaN
  const n = remPio2(x)
  if (n === null) return Math.cos(x)
  switch (n & 3) {
    case 0:
      return kernelCos(y0, y1)
    case 1:
      return -kernelSin(y0, y1, true)
    case 2:
      return -kernelCos(y0, y1)
    default:
      return kernelSin(y0, y1, true)
  }
}
