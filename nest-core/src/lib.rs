//! WASM bindings for the nesting core. A NestSession mirrors one worker's
//! NestContext on the TS side: built once from (parts, opts), then any number
//! of passes run against it so the rasterized mask cache warms up once. It
//! exposes the grid half of a pass (RasterEngine in nester.ts); the pass itself
//! is driven from TypeScript.

pub mod grid;
pub mod leftover;
pub mod nest;

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct NestSession {
    ctx: nest::NestContext,
}

#[wasm_bindgen]
impl NestSession {
    /// parts_json: NestPart[]; opts_json: NestOptions — the exact TS shapes.
    /// rotations_json: { partId: degrees[] }, each part's allowed orientations
    /// (rotationsJson() in wasm-raster.ts); parts left out use the rotation steps.
    #[wasm_bindgen(constructor)]
    pub fn new(parts_json: &str, opts_json: &str, rotations_json: &str) -> Result<NestSession, JsError> {
        let parts: Vec<nest::NestPart> =
            serde_json::from_str(parts_json).map_err(|e| JsError::new(&format!("bad parts: {e}")))?;
        let opts: nest::NestOptions =
            serde_json::from_str(opts_json).map_err(|e| JsError::new(&format!("bad options: {e}")))?;
        let by_id: std::collections::HashMap<String, Vec<f64>> =
            serde_json::from_str(rotations_json).map_err(|e| JsError::new(&format!("bad rotations: {e}")))?;
        let mut rotations = std::collections::HashMap::new();
        for (id, list) in by_id {
            let id: i32 = id.parse().map_err(|_| JsError::new(&format!("bad part id in rotations: {id}")))?;
            rotations.insert(id, list);
        }
        let ctx =
            nest::NestContext::new(parts, opts, rotations).ok_or_else(|| JsError::new("nothing to nest"))?;
        Ok(NestSession { ctx })
    }

    #[wasm_bindgen(js_name = instanceCount)]
    pub fn instance_count(&self) -> usize {
        self.ctx.instance_count()
    }

    /// Start a pass: policy is "bl" or "contact", with `pool` sheets open;
    /// `fill`: 0 = off, 1 = PassSpec.fill, 2 = fill with PassSpec.stack (nester.ts).
    #[wasm_bindgen(js_name = beginPass)]
    pub fn begin_pass(&mut self, policy: &str, pool: usize, fill: u8) -> Result<(), JsError> {
        let policy = match policy {
            "bl" => nest::Policy::Bl,
            "contact" => nest::Policy::Contact,
            other => return Err(JsError::new(&format!("bad policy: {other}"))),
        };
        self.ctx.begin_pass(policy, pool, fill);
        Ok(())
    }

    /// Best free position for an instance (target < 0: no preferred sheet).
    /// Returns [sheet, mask, x, y, partId, theta, mirror, offX, offY, wU, hU],
    /// or an empty array if the part fits no sheet. Does not stamp.
    pub fn place(&mut self, instance: usize, target: i32, overhang: bool) -> Vec<f64> {
        let target = if target < 0 { None } else { Some(target as usize) };
        match self.ctx.place(instance, target, overhang) {
            None => Vec::new(),
            Some(f) => vec![
                f.sheet as f64,
                f.mask as f64,
                f.x as f64,
                f.y as f64,
                f.part_id as f64,
                f.theta,
                if f.mirror { 1.0 } else { 0.0 },
                f.off_x,
                f.off_y,
                f.w_u,
                f.h_u,
            ],
        }
    }

    /// Mark a placed part as occupied (see RasterEngine.stamp in nester.ts).
    pub fn stamp(&mut self, sheet: usize, mask: usize, x: usize, y: usize, span_x: bool, span_y: bool) {
        self.ctx.stamp(sheet, mask, x, y, span_x, span_y);
    }

    /// The mask a placed part was placed with: [mask, offX, offY, wU, hU], or
    /// an empty array (RasterEngine.maskOf in nester.ts).
    #[wasm_bindgen(js_name = maskOf)]
    pub fn mask_of(&mut self, instance: usize, theta: f64, mirror: bool) -> Vec<f64> {
        match self.ctx.mask_of(instance, theta, mirror) {
            None => Vec::new(),
            Some((mask, off_x, off_y, w_u, h_u)) => vec![mask as f64, off_x, off_y, w_u, h_u],
        }
    }

    /// Mark a rectangle of pixels as taken (RasterEngine.block in nester.ts).
    pub fn block(&mut self, sheet: usize, x0: usize, y0: usize, x1: usize, y1: usize) {
        self.ctx.block(sheet, x0, y0, x1, y1);
    }

    /// The leftover pieces of one sheet, [x, y, w, h, weight] each; placements
    /// are [part id, mirrored, cos, sin, tx, ty] each (RasterEngine.sheetLeftover).
    #[wasm_bindgen(js_name = sheetLeftover)]
    pub fn sheet_leftover(&self, placements: &[f64], w: f64, h: f64, min_share: f64, min_width: f64) -> Vec<f64> {
        self.ctx.sheet_leftover(placements, w, h, min_share, min_width)
    }

    #[wasm_bindgen(js_name = sheetCount)]
    pub fn sheet_count(&self) -> usize {
        self.ctx.sheet_count()
    }
}
