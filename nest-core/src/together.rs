//! Moving all parts of a strip at once (after Li & Milenkovic 1995 and Gomes
//! & Oliveira 2006): every pair of parts that could meet is held apart by one
//! straight line per pair of convex pieces, and among the shifts that respect
//! those lines a linear program finds the ones that make the strip shortest.
//! A layout with small overlaps comes out without any, if there is a way.
//!
//! The program is solved by a primal-dual interior point method (Mehrotra's),
//! whose equations stay in a narrow band because parts only touch neighbours.

/// value . z >= bound, over at most four of the unknowns.
#[derive(Clone, Copy, Debug)]
pub struct Row {
    pub index: [u32; 4],
    pub value: [f64; 4],
    pub bound: f64,
}

impl Row {
    pub fn new(terms: &[(usize, f64)], bound: f64) -> Row {
        let mut row = Row { index: [0; 4], value: [0.0; 4], bound };
        for (k, &(index, value)) in terms.iter().enumerate() {
            row.index[k] = index as u32;
            row.value[k] = value;
        }
        row
    }

    #[inline(always)]
    fn dot(&self, z: &[f64]) -> f64 {
        (0..4).map(|k| self.value[k] * z[self.index[k] as usize]).sum()
    }
}

/// Symmetric positive definite, by rows from the first entry that is not zero.
struct Banded {
    first: Vec<usize>,
    start: Vec<usize>,
    data: Vec<f64>,
}

impl Banded {
    fn new(rows: &[Row], n: usize) -> Banded {
        let mut first: Vec<usize> = (0..n).collect();
        for row in rows {
            let used = (0..4).filter(|&k| row.value[k] != 0.0);
            let least = used.clone().map(|k| row.index[k] as usize).min().unwrap_or(0);
            for k in used {
                let i = row.index[k] as usize;
                first[i] = first[i].min(least);
            }
        }
        let mut start = Vec::with_capacity(n);
        let mut size = 0;
        for i in 0..n {
            start.push(size);
            size += i - first[i] + 1;
        }
        Banded { first, start, data: vec![0.0; size] }
    }

    fn factor(&mut self) -> bool {
        let n = self.first.len();
        for i in 0..n {
            let (head, tail) = self.data.split_at_mut(self.start[i]);
            let row_i = &mut tail[..i - self.first[i] + 1];
            for j in self.first[i]..i {
                let from = self.first[i].max(self.first[j]);
                let row_j = &head[self.start[j]..self.start[j] + j - self.first[j] + 1];
                let mut sum = row_i[j - self.first[i]];
                let (a, b) = (&row_i[from - self.first[i]..j - self.first[i]], &row_j[from - self.first[j]..j - self.first[j]]);
                sum -= a.iter().zip(b).map(|(p, q)| p * q).sum::<f64>();
                row_i[j - self.first[i]] = sum / row_j[j - self.first[j]];
            }
            let last = i - self.first[i];
            let square: f64 = row_i[..last].iter().map(|v| v * v).sum();
            let pivot = row_i[last] - square;
            if !(pivot > 0.0) {
                return false;
            }
            row_i[last] = pivot.sqrt();
        }
        true
    }

    fn solve(&self, v: &mut [f64]) {
        let n = self.first.len();
        for i in 0..n {
            let row = &self.data[self.start[i]..self.start[i] + i - self.first[i] + 1];
            let sum: f64 = row[..i - self.first[i]].iter().zip(&v[self.first[i]..i]).map(|(p, q)| p * q).sum();
            v[i] = (v[i] - sum) / row[i - self.first[i]];
        }
        for i in (0..n).rev() {
            let row = &self.data[self.start[i]..self.start[i] + i - self.first[i] + 1];
            v[i] /= row[i - self.first[i]];
            let vi = v[i];
            for (k, p) in row[..i - self.first[i]].iter().enumerate() {
                v[self.first[i] + k] -= p * vi;
            }
        }
    }
}

/// The z that respects every row and makes its last entry least, from `z` as a
/// first guess (it need not respect them). Lengths should be around 1.
/// None if there is none, or none was found, or as soon as it is certain that
/// the last entry would be above `limit`; for that the rows must keep the other
/// entries within `reach` of 0.
pub fn least_last(rows: &[Row], mut z: Vec<f64>, reach: f64, limit: f64) -> Option<Vec<f64>> {
    let (n, m) = (z.len(), rows.len());
    let mut matrix = Banded::new(rows, n);
    let mut slack: Vec<f64> = rows.iter().map(|r| (r.dot(&z) - r.bound).max(0.01)).collect();
    let mut force: Vec<f64> = slack.iter().map(|s| (1e-3 / s).min(0.1)).collect();
    let (mut d_slack, mut d_force) = (vec![0.0; m], vec![0.0; m]);
    let mut target = vec![0.0; m];
    let mut miss = vec![0.0; m];
    for round in 0..40 {
        let mu = slack.iter().zip(&force).map(|(s, l)| s * l).sum::<f64>() / m as f64;
        let mut worst_miss = 0.0f64;
        for (k, row) in rows.iter().enumerate() {
            miss[k] = row.dot(&z) - slack[k] - row.bound;
            worst_miss = worst_miss.max(miss[k].abs());
        }
        // A^T force - c, c = 1 on the last unknown.
        let mut dual = vec![0.0; n];
        dual[n - 1] = -1.0;
        for (row, &l) in rows.iter().zip(&force) {
            for k in 0..4 {
                dual[row.index[k] as usize] += row.value[k] * l;
            }
        }
        let worst_dual = dual.iter().fold(0.0f64, |a, v| a.max(v.abs()));
        if mu * (m as f64) < 1e-8 && worst_miss < 1e-12 && worst_dual < 1e-6 {
            return Some(z);
        }
        // Any forces that are not negative say how low the last entry can go:
        // bound . force, less what the forces out of balance could still win.
        let floor = rows.iter().zip(&force).map(|(r, l)| r.bound * l).sum::<f64>()
            - dual[..n - 1].iter().map(|v| v.abs()).sum::<f64>() * reach
            - dual[n - 1].abs() * limit;
        if floor > limit * (1.0 + 1e-9) {
            return None;
        }
        // By then a program with a solution has all but met its rows.
        if !mu.is_finite() || mu > 1e12 || (round == 14 && worst_miss > 1e-4) {
            return None;
        }
        matrix.data.fill(0.0);
        for (k, row) in rows.iter().enumerate() {
            let d = force[k] / slack[k];
            for p in 0..4 {
                if row.value[p] == 0.0 {
                    continue;
                }
                for q in 0..4 {
                    let (i, j) = (row.index[p] as usize, row.index[q] as usize);
                    if row.value[q] != 0.0 && j <= i {
                        matrix.data[matrix.start[i] + j - matrix.first[i]] += d * row.value[p] * row.value[q];
                    }
                }
            }
        }
        for i in 0..n {
            let at = matrix.start[i] + i - matrix.first[i];
            matrix.data[at] += 1e-13 * (1.0 + matrix.data[at]);
        }
        if !matrix.factor() {
            return None;
        }
        let mut dz = vec![0.0; n];
        for corrector in [false, true] {
            if corrector {
                let (sp, sd) = steps(&slack, &d_slack, &force, &d_force);
                let after = (0..m).map(|k| (slack[k] + sp * d_slack[k]) * (force[k] + sd * d_force[k])).sum::<f64>() / m as f64;
                let sigma = (after / mu).powi(3);
                for k in 0..m {
                    target[k] = sigma * mu - slack[k] * force[k] - d_slack[k] * d_force[k];
                }
            } else {
                for k in 0..m {
                    target[k] = -slack[k] * force[k];
                }
            }
            dz.copy_from_slice(&dual);
            for (k, row) in rows.iter().enumerate() {
                let v = (target[k] - force[k] * miss[k]) / slack[k];
                for p in 0..4 {
                    dz[row.index[p] as usize] += row.value[p] * v;
                }
            }
            matrix.solve(&mut dz);
            for (k, row) in rows.iter().enumerate() {
                d_slack[k] = row.dot(&dz) + miss[k];
                d_force[k] = (target[k] - force[k] * d_slack[k]) / slack[k];
            }
        }
        let (sp, sd) = steps(&slack, &d_slack, &force, &d_force);
        let (sp, sd) = ((0.995 * sp).min(1.0), (0.995 * sd).min(1.0));
        for i in 0..n {
            z[i] += sp * dz[i];
        }
        for k in 0..m {
            slack[k] += sp * d_slack[k];
            force[k] += sd * d_force[k];
        }
    }
    None
}

/// How far (at most 1.005) both steps can go before something turns negative.
fn steps(slack: &[f64], d_slack: &[f64], force: &[f64], d_force: &[f64]) -> (f64, f64) {
    let limit = |v: &[f64], d: &[f64]| v.iter().zip(d).fold(1.006f64, |a, (v, d)| if *d < 0.0 { a.min(-v / d) } else { a });
    (limit(slack, d_slack), limit(force, d_force))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_least() {
        // x >= 1, y >= x + 2, last >= y + 0.5, last >= 3 - x.
        let rows = [Row::new(&[(0, 1.0)], 1.0), Row::new(&[(1, 1.0), (0, -1.0)], 2.0), Row::new(&[(2, 1.0), (1, -1.0)], 0.5), Row::new(&[(2, 1.0), (0, 1.0)], 3.0), Row::new(&[(0, -1.0)], -5.0), Row::new(&[(1, -1.0)], -9.0)];
        let z = least_last(&rows, vec![0.0, 0.0, 0.0], 9.0, 9.0).unwrap();
        assert!((z[2] - 3.5).abs() < 1e-6, "{z:?}");
        assert!(least_last(&rows, vec![0.0, 0.0, 0.0], 9.0, 3.6).is_some());
        assert!(least_last(&rows, vec![0.0, 0.0, 0.0], 9.0, 3.4).is_none());
        // x >= 1 and x <= 0.5: nothing does.
        let rows = [Row::new(&[(0, 1.0)], 1.0), Row::new(&[(0, -1.0)], -0.5), Row::new(&[(1, 1.0), (0, -1.0)], 0.0)];
        assert!(least_last(&rows, vec![0.0, 0.0], 9.0, 9.0).is_none());
    }
}
