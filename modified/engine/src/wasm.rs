//! Browser entry point.
//!
//! No `wasm-bindgen`: the surface is small enough that a C ABI plus one flat
//! `f32` buffer is simpler, has no build-tool dependency, and costs nothing at
//! the boundary. JS reads the buffer straight out of the wasm linear memory,
//! so a frame of render state crosses with zero serialisation.
//!
//! Because it is the same crate the training loop links, the browser and the
//! trainer run byte-identical physics. That is the whole reason for compiling
//! to wasm rather than keeping a second engine in JS.

use crate::directional::{apply_direction, apply_human_direction};
use crate::duel::{apply_duel_action, inflated_boxes, DUEL_ACTIONS};
use crate::duel_obs::{
    encode as encode_duel, DuelObservation, SeatHistory, BULLET_SLOTS as DUEL_BULLET_SLOTS,
    DODGE_DIM, DODGE_OFFSET, OBS_DIM as DUEL_OBS_DIM, OBS_SCHEMA_VERSION,
};
use crate::game::{Event, Game};
use crate::maze::{calc_reachable, CustomMazeSpec, Maze, MazeConstraints};
use crate::laika::LaikaAI;
use crate::reward::{
    RewardConfig, RewardTracker, CH_STYLE, CH_TERMINAL, REWARD_CHANNELS, REWARD_INFO_LEN,
};
use crate::sandbox::{preview_human_input, OppModel};
use crate::score::{dodge_safety, DODGE_HORIZON};
use crate::semantic_obs::{
    encode as encode_semantic, SemanticObsState, SemanticObservation, BULLET_SLOTS, OBS_DIM,
};
use crate::teacher::KillFieldAgent;
use crate::tuning::Tuning;
use std::collections::VecDeque;

#[derive(Clone, Copy, Default)]
#[cfg_attr(any(test, feature = "tas-audit"), derive(Debug))]
struct TankControls {
    forward: bool,
    backup: bool,
    left: bool,
    right: bool,
    fire: bool,
}

impl TankControls {
    fn read(game: &Game, tank: usize) -> Self {
        let t = &game.tanks[tank];
        Self { forward: t.forward, backup: t.backup, left: t.turn_left, right: t.turn_right, fire: t.fire }
    }

    fn apply(self, game: &mut Game, tank: usize) {
        let t = &mut game.tanks[tank];
        t.forward = self.forward;
        t.backup = self.backup;
        t.turn_left = self.left;
        t.turn_right = self.right;
        t.fire = self.fire;
        t.forward_amount = None;
        t.backup_amount = None;
        t.turn_left_amount = None;
        t.turn_right_amount = None;
    }
}

/// Layout of the render buffer, in `f32` slots.
///
///   [0]  maze width          [1]  maze height
///   [2]  scale               [3]  wall half thickness
///   [4]  shake               [5]  wall count
///   [6]  tank count          [7]  bullet count
///   [8]  frame               [9]  round number
///   [10] score 0             [11] score 1
///   [12] alive count         [13] end count
///   [14] frozen              [15] last round winner (-1 none, 2 double death)
///   [16] painted cell count [17] current paint score
///   then 120 paint flags in x-major order
///   then  wall_count * 4   : x1, y1, x2, y2
///   then  tank_count * 6   : x, y, rotation, alive, number, display_scale
///   then  bullet_count * 2 : x, y
pub const HEADER_SLOTS: usize = 18;
pub const PAINT_SLOTS: usize = 12 * 10;

#[derive(Clone)]
#[cfg_attr(any(test, feature = "tas-audit"), derive(Debug))]
pub struct Handle {
    game: Game,
    agents: Vec<Option<KillFieldAgent>>,
    agent_enabled: Vec<bool>,
    agent_delay: Vec<usize>,
    agent_queue: Vec<VecDeque<TankControls>>,
    tas_actions: [u8; 2],
    render: Vec<f32>,
    last_winner: f32,
    reward: RewardTracker,
    paint_profile: bool,
    paint_step: [f64; REWARD_CHANNELS],
    paint_cumulative: [f64; REWARD_CHANNELS],
    paint_round_total: f64,
    paint_match_total: f64,
    semantic_state: SemanticObsState,
    semantic: SemanticObservation,
    semantic_buffer: Vec<f32>,
    hybrid_obs: [DuelObservation; 2],
    hybrid_history: [SeatHistory; 2],
    hybrid_prev_pose: [[f64; 3]; 2],
    hybrid_boxes: Vec<[f64; 4]>,
    hybrid_buffer: [Vec<f32>; 2],
    hybrid_dodge: [[f32; DODGE_DIM]; 2],
}

/// Owned, immutable copy of the entire browser engine, including planners,
/// queued controls, reward bookkeeping and observation history. Maze geometry
/// is shared through immutable Arcs; all mutable state is cloned.
pub struct Snapshot {
    handle: Handle,
}

/// Version of the complete in-memory TAS snapshot API (not a disk format).
#[no_mangle]
pub extern "C" fn kf_tas_version() -> u32 {
    1
}

/// Capture at a frame boundary, after applying any inputs belonging to it.
/// The caller owns the returned snapshot until `kf_snapshot_free`.
///
/// # Safety
/// `h` must be null or a live handle returned by `kf_new`, with no concurrent
/// access. A null handle returns a null snapshot.
#[no_mangle]
pub unsafe extern "C" fn kf_snapshot(h: *const Handle) -> *mut Snapshot {
    match h.as_ref() {
        Some(handle) => Box::into_raw(Box::new(Snapshot { handle: handle.clone() })),
        None => std::ptr::null_mut(),
    }
}

/// Restore without consuming or modifying the snapshot, so it can be reused.
/// Returns 1 on success and 0 for null arguments. Previously returned render,
/// reward and observation pointers must be reacquired after a restore.
///
/// # Safety
/// Non-null arguments must be live allocations from `kf_new` / `kf_snapshot`,
/// with no concurrent access. A snapshot may restore a different live handle.
#[no_mangle]
pub unsafe extern "C" fn kf_restore(h: *mut Handle, snapshot: *const Snapshot) -> u32 {
    match (h.as_mut(), snapshot.as_ref()) {
        (Some(handle), Some(snapshot)) => {
            *handle = snapshot.handle.clone();
            1
        }
        _ => 0,
    }
}

/// # Safety
/// `snapshot` must be null or an unfreed pointer returned by `kf_snapshot`.
/// It must not be used after this call.
#[no_mangle]
pub unsafe extern "C" fn kf_snapshot_free(snapshot: *mut Snapshot) {
    if !snapshot.is_null() {
        drop(Box::from_raw(snapshot));
    }
}

fn build_render(h: &mut Handle) {
    let g = &h.game;
    let out = &mut h.render;
    out.clear();
    out.resize(HEADER_SLOTS, 0.0);
    out[0] = g.maze.w as f32;
    out[1] = g.maze.h as f32;
    out[2] = g.scale as f32;
    out[3] = g.wall_half_t as f32;
    out[4] = g.shake as f32;
    out[5] = g.walls.len() as f32;
    out[6] = g.tanks.len() as f32;
    out[7] = g.bullets.len() as f32;
    out[8] = g.frame as f32;
    out[9] = g.round_number as f32;
    out[10] = *g.scores.first().unwrap_or(&0) as f32;
    out[11] = *g.scores.get(1).unwrap_or(&0) as f32;
    out[12] = g.alive_count as f32;
    out[13] = g.end_count as f32;
    out[14] = if g.frozen { 1.0 } else { 0.0 };
    out[15] = h.last_winner;
    out[16] = h.semantic_state.painted_count() as f32;
    out[17] = h.semantic_state.paint_score() as f32;
    out.extend(
        h.semantic_state
            .painted_cells()
            .iter()
            .map(|&painted| painted as u8 as f32),
    );
    for w in g.walls.iter() {
        out.extend_from_slice(&[w[0] as f32, w[1] as f32, w[2] as f32, w[3] as f32]);
    }
    for t in &g.tanks {
        out.extend_from_slice(&[
            t.x as f32,
            t.y as f32,
            t.rotation as f32,
            if t.alive { 1.0 } else { 0.0 },
            t.number as f32,
            t.display_scale as f32,
        ]);
    }
    for b in &g.bullets {
        out.extend_from_slice(&[b.x as f32, b.y as f32]);
    }
}

fn tank_poses(game: &Game) -> [[f64; 3]; 2] {
    std::array::from_fn(|i| {
        let t = &game.tanks[i];
        [t.x, t.y, t.rotation]
    })
}

/// `laika_mask` is a bitmask of tanks driven by the scripted opponent.
#[no_mangle]
pub extern "C" fn kf_new(seed: u32, laika_mask: u32) -> *mut Handle {
    let ai: Vec<usize> = (0..2usize).filter(|i| laika_mask & (1 << i) != 0).collect();
    let game = Game::with_ai(seed, 2, &ai);
    let hybrid_prev_pose = tank_poses(&game);
    let hybrid_boxes = inflated_boxes(&game);
    let mut h = Box::new(Handle {
        game,
        agents: vec![None, None],
        agent_enabled: vec![true, true],
        agent_delay: vec![0, 0],
        agent_queue: vec![VecDeque::new(), VecDeque::new()],
        tas_actions: [u8::MAX; 2],
        render: Vec::new(),
        last_winner: -1.0,
        reward: RewardTracker::new(0),
        paint_profile: false,
        paint_step: [0.0; REWARD_CHANNELS],
        paint_cumulative: [0.0; REWARD_CHANNELS],
        paint_round_total: 0.0,
        paint_match_total: 0.0,
        semantic_state: SemanticObsState::default(),
        semantic: SemanticObservation::default(),
        semantic_buffer: vec![0.0; OBS_DIM + BULLET_SLOTS],
        hybrid_obs: std::array::from_fn(|_| DuelObservation::default()),
        hybrid_history: [SeatHistory::default(), SeatHistory::default()],
        hybrid_prev_pose,
        hybrid_boxes,
        hybrid_buffer: std::array::from_fn(|_| vec![0.0; DUEL_OBS_DIM + DUEL_BULLET_SLOTS]),
        hybrid_dodge: [[0.0; DODGE_DIM]; 2],
    });
    build_render(&mut h);
    Box::into_raw(h)
}

/// # Safety
/// `h` must come from `kf_new` and must not be used afterwards.
#[no_mangle]
pub unsafe extern "C" fn kf_free(h: *mut Handle) {
    if !h.is_null() {
        drop(Box::from_raw(h));
    }
}

/// Attach a search agent to `tank`. `opp_l1` picks the honest opponent model
/// (freeze their current buttons) instead of replaying the Laika script — the
/// right choice when a human is on the other side.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_attach_mpc(
    h: *mut Handle,
    tank: u32,
    seed: u32,
    rays: u32,
    opp_l1: u32,
) {
    let h = &mut *h;
    let mut a = KillFieldAgent::new(tank as usize, seed);
    a.ray_count = rays as usize;
    if opp_l1 != 0 {
        a.opp_model = OppModel::L1;
    }
    h.agents[tank as usize] = Some(a);
    h.agent_enabled[tank as usize] = true;
}

/// Enable or pause one attached MPC agent without freezing game physics or
/// human input. Used by the browser's per-round human reaction delay.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_set_mpc_enabled(h: *mut Handle, tank: u32, enabled: u32) {
    let h = &mut *h;
    if let Some(value) = h.agent_enabled.get_mut(tank as usize) {
        *value = enabled != 0;
        if enabled == 0 {
            h.agent_queue[tank as usize].clear();
        }
    }
}

/// Delay a search agent's chosen controls by 0..3 physics frames. The planner
/// still observes and plans every frame; only actuation is queued. This is a
/// player-facing fairness control, not a planner tuning parameter.
#[no_mangle]
pub unsafe extern "C" fn kf_set_mpc_delay(h: *mut Handle, tank: u32, frames: u32) {
    let h = &mut *h;
    let i = tank as usize;
    if i < h.agent_delay.len() {
        h.agent_delay[i] = frames.min(3) as usize;
        h.agent_queue[i].clear();
    }
}

/// Apply one Hybrid `Discrete(18)` action to either seat.
#[no_mangle]
pub unsafe extern "C" fn kf_set_hybrid_action(h: *mut Handle, tank: u32, action: u32) {
    let h = &mut *h;
    let i = (tank as usize).min(1);
    let a = (action as u16).min(DUEL_ACTIONS as u16 - 1);
    h.hybrid_history[i].record(a);
    // DuelState supplies this counter separately in the native training path.
    // The browser owns a standalone SeatHistory, so it must advance the same
    // clock here or CHANGE_RATE_OFFSET remains zero forever.
    h.hybrid_history[i].frames = h.hybrid_history[i].frames.saturating_add(1);
    if !h.game.frozen && h.game.tanks[i].alive {
        apply_duel_action(&mut h.game, i, a);
    }
}

/// Continuous 0..1 strengths, matching the engine's human-input path — a
/// discrete controller passes 1.0 and gets the ten-degree turn lattice, a
/// human passes a fraction and does not.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_set_input(
    h: *mut Handle,
    tank: u32,
    forward: f32,
    backup: f32,
    turn_left: f32,
    turn_right: f32,
    fire: u32,
    continuous: u32,
) {
    let h = &mut *h;
    let t = &mut h.game.tanks[tank as usize];
    t.forward = forward > 0.0;
    t.backup = backup > 0.0;
    t.turn_left = turn_left > 0.0;
    t.turn_right = turn_right > 0.0;
    t.fire = fire != 0;
    if continuous != 0 {
        t.forward_amount = Some(forward as f64);
        t.backup_amount = Some(backup as f64);
        t.turn_left_amount = Some(turn_left as f64);
        t.turn_right_amount = Some(turn_right as f64);
    } else {
        t.forward_amount = None;
        t.backup_amount = None;
        t.turn_left_amount = None;
        t.turn_right_amount = None;
    }
}

/// Apply the human trigger edge immediately instead of waiting for the next
/// 25 Hz movement tick. A new bullet is authoritative immediately and becomes
/// eligible to move on the next tick.
/// Returns 1 only when a shot was created.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_set_fire_immediate(h: *mut Handle, tank: u32, pressed: u32) -> u32 {
    let h = &mut *h;
    let fired = h.game.set_human_fire_immediate(tank as usize, pressed != 0);
    if fired {
        build_render(h);
    }
    fired as u32
}

/// Return the next pose for a human input using the authoritative wall/contact
/// solver without advancing or mutating the live game. Writes x, y, rotation.
///
/// # Safety
/// `h` must come from `kf_new`; `out` must point to at least three f32 values.
#[no_mangle]
pub unsafe extern "C" fn kf_predict_human_pose(
    h: *mut Handle,
    tank: u32,
    forward: f32,
    backup: f32,
    turn_left: f32,
    turn_right: f32,
    out: *mut f32,
) {
    let h = &*h;
    let out = std::slice::from_raw_parts_mut(out, 3);
    if tank as usize >= h.game.tanks.len() {
        out.fill(0.0);
        return;
    }
    let predicted = preview_human_input(
        &h.game,
        tank as usize,
        [
            forward as f64,
            backup as f64,
            turn_left as f64,
            turn_right as f64,
        ],
    );
    out.copy_from_slice(&[
        predicted.x as f32,
        predicted.y as f32,
        predicted.rotation as f32,
    ]);
}

/// Instantly set a human tank's absolute heading when the resulting hull pose
/// is clear of walls. Used only by the optional browser accessibility control.
#[no_mangle]
pub unsafe extern "C" fn kf_set_rotation_if_clear(h: *mut Handle, tank: u32, rotation: f32) -> u32 {
    (*h).game
        .set_tank_rotation_if_clear(tank as usize, rotation as f64) as u32
}

/// World-direction input shared with PPO: 128 headings at 2.8125° + STOP.
/// Turning and forward motion are resolved by the deterministic controller.
#[no_mangle]
pub unsafe extern "C" fn kf_set_direction_input(
    h: *mut Handle,
    tank: u32,
    movement: u32,
    fire: u32,
) {
    apply_direction(
        &mut (*h).game,
        tank as usize,
        movement.min(128) as u16,
        fire.min(1) as u8,
    );
}

/// World-direction input for the human browser wheel. This intentionally has
/// different low-level motion from PPO: it aligns the nearer hull end and may
/// reverse, while the policy action contract remains forward-only.
#[no_mangle]
pub unsafe extern "C" fn kf_set_human_direction_input(
    h: *mut Handle,
    tank: u32,
    movement: u32,
    fire: u32,
) {
    apply_human_direction(
        &mut (*h).game,
        tank as usize,
        movement.min(128) as u16,
        fire.min(1) as u8,
    );
}

/// Advance one frame. Any attached search agent plans first, in tank order.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_step(h: *mut Handle) -> u32 {
    step_handle(&mut *h, None, [None; 2])
}

/// TAS uses this seed only when the old round transitions to a fresh map.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_step(h: *mut Handle, next_round_seed: u32) -> u32 {
    step_handle(&mut *h, Some(next_round_seed), [None; 2])
}

/// Advance with TAS commands. Bit 5 of either seat mask explicitly replaces
/// that seat's controls for this frame, including a zero action.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_override_step(
    h: *mut Handle,
    next_round_seed: u32,
    seeded_round: u32,
    red_mask: u32,
    black_mask: u32,
) -> u32 {
    const OVERRIDE_BIT: u32 = 1 << 5;
    let overrides = [red_mask, black_mask].map(|mask| {
        (mask & OVERRIDE_BIT != 0).then_some((mask & (OVERRIDE_BIT - 1)) as u8)
    });
    step_handle(&mut *h, (seeded_round != 0).then_some(next_round_seed), overrides)
}

#[no_mangle]
pub unsafe extern "C" fn kf_tas_ammo(h: *const Handle, seat: u32) -> i32 {
    let game = &(*h).game;
    game.tanks.get(seat as usize)
        .map_or(-1, |tank| (game.settings_max_bullets - tank.bullets_fired).clamp(0, game.settings_max_bullets))
}

/// Low byte is seat 0, next byte is seat 1. 255 means the tank did not act.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_actions(h: *const Handle) -> u32 {
    let [red, black] = (*h).tas_actions;
    u32::from_le_bytes([red, black, 0, 0])
}

/// Change the native generator at a frame boundary without resetting the game.
/// Kind 0 leaves controls to JS, 1 uses Laika, and 2 attaches Killfield.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_set_generator(h: *mut Handle, seat: u32, kind: u32, opp_l1: u32) {
    let index = seat as usize;
    if index >= 2 || kind > 2 { return; }
    {
        let h = &mut *h;
        h.game.ai_enabled[index] = kind == 1;
        h.game.ais[index] = (kind == 1).then(|| LaikaAI::new(h.game.scale, index));
        h.agents[index] = None;
        h.agent_enabled[index] = true;
        h.agent_delay[index] = 0;
        h.agent_queue[index].clear();
        TankControls::default().apply(&mut h.game, index);
    }
    if kind == 2 {
        kf_attach_mpc(h, seat, if seat == 0 { 7 } else { 11 }, 512, opp_l1);
    }
}

/// Skip the opening idle period for a newly attached advisory controller.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_plan_laika_now(h: *mut Handle, seat: u32) {
    let handle = &mut *h;
    if let Some(Some(ai)) = handle.game.ais.get_mut(seat as usize) {
        ai.plan_immediately();
    }
}

/// Steps from the current frozen state until NewRound, including its step.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_round_tail(h: *const Handle) -> i32 {
    let game = &(*h).game;
    if !game.frozen { return -1; }
    if game.reset_count >= 0 { return game.reset_count; }
    game.end_count + crate::constants::NUMBEROFFRAMESBEFORERESET - 1
}

/// Static 512-byte transfer buffer for custom maze cells (max 16x10x3 = 480 bytes).
static mut MAZE_SCRATCH: [u8; 512] = [0; 512];

/// Pointer to the 512-byte static custom maze cell transfer buffer.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_maze_scratch_ptr() -> *mut u8 {
    &raw mut MAZE_SCRATCH as *mut u8
}

/// Number of bytes required to read the active maze's `[ground, bottom, left]` cells.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_maze_cells_len(h: *const Handle) -> u32 {
    if h.is_null() { return 0; }
    let maze = &(*h).game.maze;
    (maze.w * maze.h * 3) as u32
}

/// Copy the active maze cells (column-major `x * h + y`, 3 bytes per cell) into `out`.
/// Returns bytes written.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_read_maze_cells(h: *const Handle, out: *mut u8, max_len: u32) -> u32 {
    if h.is_null() || out.is_null() { return 0; }
    let maze = &(*h).game.maze;
    let needed = maze.w * maze.h * 3;
    if (max_len as usize) < needed { return 0; }
    let dst = std::slice::from_raw_parts_mut(out, needed);
    for (i, c) in maze.cells.iter().enumerate() {
        let base = i * 3;
        dst[base] = c[0];
        dst[base + 1] = c[1];
        dst[base + 2] = c[2];
    }
    needed as u32
}

/// Set optional `(base_deg, spread_deg)` spawn angle ranges used by the next `kf_tas_set_custom_maze`.
/// A `spread_deg >= 360` keeps full 360-degree random spawn orientation.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_set_custom_spawn_angles(
    h: *mut Handle,
    base0_deg: i32,
    spread0_deg: i32,
    base1_deg: i32,
    spread1_deg: i32,
) {
    if h.is_null() { return; }
    (*h).game.pending_spawn_angles = [
        Some((base0_deg, spread0_deg.clamp(0, 360))),
        Some((base1_deg, spread1_deg.clamp(0, 360))),
    ];
}

/// Set a custom maze spec (with optional holes and fixed spawns).
/// Returns 1 on success, 0 if dimensions/data/connectivity are invalid.
/// When `apply_now != 0`, resets the current round immediately onto the custom maze.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_set_custom_maze(
    h: *mut Handle,
    w: u32,
    h_rows: u32,
    cells_ptr: *const u8,
    cells_len: u32,
    spawn0_x: i32,
    spawn0_y: i32,
    spawn1_x: i32,
    spawn1_y: i32,
    apply_now: u32,
) -> u32 {
    if h.is_null() || cells_ptr.is_null() { return 0; }
    let w = w as usize;
    let h_rows = h_rows as usize;
    if !(2..=16).contains(&w) || !(2..=10).contains(&h_rows) { return 0; }
    let needed = w * h_rows * 3;
    if (cells_len as usize) < needed { return 0; }
    let src = std::slice::from_raw_parts(cells_ptr, needed);
    let mut cells = Vec::with_capacity(w * h_rows);
    for i in 0..(w * h_rows) {
        let base = i * 3;
        cells.push([
            if src[base] != 0 { 1 } else { 0 },
            if src[base + 1] != 0 { 1 } else { 0 },
            if src[base + 2] != 0 { 1 } else { 0 },
        ]);
    }
    let maze = Maze { w, h: h_rows, cells };
    let parse_spawn = |sx: i32, sy: i32| -> Option<(usize, usize)> {
        if sx >= 0 && sy >= 0 && (sx as usize) < w && (sy as usize) < h_rows {
            let coord = (sx as usize, sy as usize);
            if maze.has_ground(sx as i64, sy as i64) { Some(coord) } else { None }
        } else {
            None
        }
    };
    let s0 = parse_spawn(spawn0_x, spawn0_y);
    let s1 = parse_spawn(spawn1_x, spawn1_y);
    let start = s0.or_else(|| {
        (0..w).flat_map(|x| (0..h_rows).map(move |y| (x, y)))
            .find(|&(x, y)| maze.has_ground(x as i64, y as i64))
    });
    let Some(start) = start else { return 0; };
    let reach = calc_reachable(&maze, start.0, start.1);
    if reach.cells.len() < 2 { return 0; }
    if let Some((sx, sy)) = s1 {
        if reach.index[sx * h_rows + sy] == usize::MAX { return 0; }
    }
    let handle = &mut *h;
    let spawn_angles = std::mem::replace(&mut handle.game.pending_spawn_angles, [None, None]);
    handle.game.custom_maze = Some(CustomMazeSpec { maze, spawns: [s0, s1], spawn_angles });
    if apply_now != 0 {
        handle.game.round_number = (handle.game.round_number - 1).max(0);
        handle.game.frozen = false;
        handle.game.end_count = crate::constants::NUMBEROFFRAMESBEFOREEND + crate::constants::NUMBEROFFRAMESFROZEN;
        handle.game.reset_count = -1;
        handle.game.shake = 0.0;
        handle.game.setup_battle();
        handle.hybrid_history = [SeatHistory::default(), SeatHistory::default()];
        handle.hybrid_prev_pose = tank_poses(&handle.game);
        handle.hybrid_boxes = inflated_boxes(&handle.game);
        for queue in &mut handle.agent_queue { queue.clear(); }
        build_render(handle);
    }
    1
}

/// Clear any pending custom maze override so subsequent rounds use normal generation.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_clear_custom_maze(h: *mut Handle) {
    if h.is_null() { return; }
    (*h).game.custom_maze = None;
}

/// Enable or disable constrained random maze generation for subsequent rounds.
#[no_mangle]
pub unsafe extern "C" fn kf_tas_set_maze_constraints(
    h: *mut Handle,
    enabled: u32,
    min_w: u32,
    max_w: u32,
    min_h: u32,
    max_h: u32,
    wall_density_pct: u32,
    min_spawn_dist: u32,
    remove_dead_ends_pct: u32,
    symmetric: u32,
) {
    if h.is_null() { return; }
    (*h).game.maze_constraints = if enabled != 0 {
        let min_w = min_w.clamp(3, 16) as usize;
        let max_w = max_w.clamp(min_w as u32, 16) as usize;
        let min_h = min_h.clamp(3, 10) as usize;
        let max_h = max_h.clamp(min_h as u32, 10) as usize;
        Some(MazeConstraints {
            min_w,
            max_w,
            min_h,
            max_h,
            wall_density_pct: wall_density_pct.min(100),
            min_spawn_dist: min_spawn_dist.min(26),
            remove_dead_ends_pct: remove_dead_ends_pct.min(100),
            symmetric: symmetric != 0,
        })
    } else {
        None
    };
}

fn step_handle(h: &mut Handle, next_round_seed: Option<u32>, tas_overrides: [Option<u8>; 2]) -> u32 {
    // The next observation recovers velocity from this pre-step pose.
    h.hybrid_prev_pose = tank_poses(&h.game);
    for i in 0..2usize {
        if h.agent_enabled[i] {
            if let Some(mut a) = h.agents[i].take() {
                a.drive(&mut h.game);
                h.agents[i] = Some(a);
                let planned = TankControls::read(&h.game, i);
                h.agent_queue[i].push_back(planned);
                let applied = if h.agent_queue[i].len() > h.agent_delay[i] {
                    h.agent_queue[i].pop_front().unwrap_or_default()
                } else {
                    TankControls::default()
                };
                applied.apply(&mut h.game, i);
            }
        } else if let Some(tank) = h.game.tanks.get_mut(i) {
            // Do not leave the last MPC action latched while the planner is paused.
            tank.forward = false;
            tank.backup = false;
            tank.turn_left = false;
            tank.turn_right = false;
            tank.fire = false;
            tank.forward_amount = None;
            tank.backup_amount = None;
            tank.turn_left_amount = None;
            tank.turn_right_amount = None;
        }
    }
    h.tas_actions = [u8::MAX; 2];
    let events = h.game.step_with_round_seed(next_round_seed, tas_overrides, Some(&mut h.tas_actions));
    h.paint_step.fill(0.0);
    let mut flags = 0u32;
    let mut new_round = false;
    for e in &events {
        match e {
            Event::NewRound(_) => {
                flags |= 1;
                new_round = true;
                h.hybrid_history = [SeatHistory::default(), SeatHistory::default()];
                h.hybrid_prev_pose = tank_poses(&h.game);
                h.hybrid_boxes = inflated_boxes(&h.game);
                for queue in &mut h.agent_queue { queue.clear(); }
            }
            Event::Fire(_) => flags |= 2,
            Event::Bounce(_) => flags |= 4,
            Event::Hit { .. } => flags |= 8,
            Event::Destroy(_) => flags |= 16,
            Event::Expire(_) => flags |= 32,
            Event::RoundEnd(w) => {
                flags |= 64;
                h.last_winner = match w {
                    Some(n) => *n as f32,
                    None => 2.0,
                };
                if h.paint_profile {
                    h.paint_step[CH_TERMINAL] += match w {
                        Some(0) => 20.0,
                        Some(_) => -20.0,
                        None => 0.0,
                    };
                }
            }
        }
    }
    if h.paint_profile {
        if new_round {
            h.paint_round_total = 0.0;
        }
        h.paint_step[CH_STYLE] += h.semantic_state.update_paint(&h.game, 0);
        let total: f64 = h.paint_step.iter().sum();
        h.paint_round_total += total;
        h.paint_match_total += total;
        for i in 0..REWARD_CHANNELS {
            h.paint_cumulative[i] += h.paint_step[i];
        }
    } else {
        h.reward.process(&h.game, &events);
    }
    build_render(h);
    flags
}

/// # Safety
/// `h` must come from `kf_new`. The pointer is invalidated by the next
/// `kf_step`, so read the buffer before stepping again.
#[no_mangle]
pub unsafe extern "C" fn kf_render_ptr(h: *mut Handle) -> *const f32 {
    (*h).render.as_ptr()
}

/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_render_len(h: *mut Handle) -> u32 {
    (*h).render.len() as u32
}

/// Eight f32 of scratch for `kf_agent_info`. A static rather than a JS-side
/// allocation because the module exports no allocator.
static mut SCRATCH: [f32; 64] = [0.0; 64];

/// # Safety
/// The returned pointer is valid for the module's lifetime.
#[no_mangle]
pub unsafe extern "C" fn kf_scratch_ptr() -> *mut f32 {
    &raw mut SCRATCH as *mut f32
}

/// Planner telemetry for the review overlay: decision kind as a small enum,
/// the chosen action, median and p95 plan latency.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_agent_info(h: *mut Handle, tank: u32, out: *mut f32) {
    let h = &*h;
    let out = std::slice::from_raw_parts_mut(out, 12);
    match h.agents[tank as usize].as_ref() {
        None => out.fill(-1.0),
        Some(a) => {
            let t = a.telemetry();
            out[0] = t.action[0] as f32;
            out[1] = t.action[1] as f32;
            out[2] = t.action[2] as f32;
            out[3] = match t.decision.as_str() {
                "hold" => 0.0,
                "plan" => 1.0,
                "plan:fire_then_move" => 2.0,
                "post_kill_hold" => 3.0,
                "post_kill_plan" => 4.0,
                s if s.ends_with(":own_bullet_guard") => 5.0,
                _ => -1.0,
            };
            out[4] = t.plan_median_ms as f32;
            out[5] = t.plan_p95_ms as f32;
            out[6] = t.hunt_chain as f32;
            out[7] = t.field_builds as f32;
            out[8] = t.mean_field_build_ms as f32;
            out[9] = t.hunt_chain_total as f32;
            out[10] = t.own_bullet_guard_events as f32;
            out[11] = t.no_effect_events as f32;
        }
    }
}

/// Number of tunable AI weights exposed by `kf_set_tuning`.
#[no_mangle]
pub extern "C" fn kf_tuning_param_count() -> u32 {
    16
}

/// Set one tuning weight (by index, matching `killfield/src/killfield/tuning.js`'s
/// `TUNING_SCHEMA` order) on the search agent attached to `tank`. A no-op if no
/// agent is attached there.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_set_tuning(h: *mut Handle, tank: u32, index: u32, value: f32) {
    let h = &mut *h;
    if let Some(a) = h.agents[tank as usize].as_mut() {
        set_tuning_field(&mut a.tuning, index, value as f64);
    }
}

/// Restore the attached agent's tuning to `Tuning::default()`.
///
/// # Safety
/// `h` must come from `kf_new`.
#[no_mangle]
pub unsafe extern "C" fn kf_reset_tuning(h: *mut Handle, tank: u32) {
    let h = &mut *h;
    if let Some(a) = h.agents[tank as usize].as_mut() {
        a.tuning = Tuning::default();
    }
}

fn set_tuning_field(t: &mut Tuning, index: u32, value: f64) {
    match index {
        0 => t.field_ascent_weight = value,
        1 => t.field_peak_weight = value,
        2 => t.guidance_progress_weight = value,
        3 => t.hunt_chain_gain_weight = value,
        4 => t.hunt_time_scale_seconds = value,
        5 => t.hunt_time_max_multiplier = value,
        6 => t.alignment_weight = value,
        7 => t.mobility_weight = value,
        8 => t.good_fire_bonus = value,
        9 => t.shot_flight_time_weight = value,
        10 => t.ammo_reserve_weight = value,
        11 => t.ammo_flight_pressure = value,
        12 => t.failed_fire_penalty = value,
        13 => t.suicide_fire_penalty = value,
        14 => t.active_kill_time_weight = value,
        15 => t.risk_weight = value,
        _ => {}
    }
}

/// Change one reward-lab parameter. This never mutates game physics or either
/// controller; it only changes the observer attached to tank 0.
#[no_mangle]
pub unsafe extern "C" fn kf_reward_set_param(h: *mut Handle, index: u32, value: f32) {
    (*h).reward.config.set(index, value as f64);
}

/// Clear the reward ledger and temporal windows while preserving parameters.
#[no_mangle]
pub unsafe extern "C" fn kf_reward_reset(h: *mut Handle) {
    let h = &mut *h;
    if h.paint_profile {
        h.paint_step.fill(0.0);
        h.paint_cumulative.fill(0.0);
        h.paint_round_total = 0.0;
        h.paint_match_total = 0.0;
    } else {
        h.reward.reset_tracking();
    }
}

/// Profile 0 is the full reward lab, 1 is PPO R1 and 2 is paint-v1.
#[no_mangle]
pub unsafe extern "C" fn kf_reward_set_profile(h: *mut Handle, profile: u32) {
    let h = &mut *h;
    h.paint_profile = profile == 2;
    h.paint_step.fill(0.0);
    h.paint_cumulative.fill(0.0);
    h.paint_round_total = 0.0;
    h.paint_match_total = 0.0;
    h.semantic_state.reset();
    h.reward = if profile == 1 {
        RewardTracker::new_r1(0)
    } else {
        RewardTracker::new(0)
    };
}

/// Restore the design defaults and clear the reward ledger.
#[no_mangle]
pub unsafe extern "C" fn kf_reward_defaults(h: *mut Handle) {
    (*h).reward.config = RewardConfig::default();
    (*h).reward.reset_tracking();
}

#[no_mangle]
pub extern "C" fn kf_reward_param_count() -> u32 {
    crate::reward::param::COUNT
}

/// Copy the current per-channel reward telemetry to wasm scratch memory.
#[no_mangle]
pub unsafe extern "C" fn kf_reward_info(h: *mut Handle, out: *mut f32) {
    let h = &mut *h;
    let values = if h.paint_profile {
        let mut values = [0.0f32; REWARD_INFO_LEN];
        values[0] = h.paint_step.iter().sum::<f64>() as f32;
        values[1] = h.paint_round_total as f32;
        values[2] = h.paint_match_total as f32;
        for i in 0..REWARD_CHANNELS {
            values[3 + i] = h.paint_step[i] as f32;
            values[20 + i] = h.paint_cumulative[i] as f32;
        }
        values[18] = h.semantic_state.painted_count() as f32;
        values[30] = h.game.round_number as f32;
        values
    } else {
        h.reward.info()
    };
    let out = std::slice::from_raw_parts_mut(out, REWARD_INFO_LEN);
    out.copy_from_slice(&values);
}

/// Encode schema-5 observation for a browser-hosted learned policy.
/// The packed action is movement*2+fire, or -1 at a round boundary.
#[no_mangle]
pub unsafe extern "C" fn kf_semantic_observation(
    h: *mut Handle,
    tank: u32,
    last_action: i32,
) -> *const f32 {
    let h = &mut *h;
    let mut state = h.semantic_state.clone();
    if (0..258).contains(&last_action) {
        let action = last_action as u16;
        state.push_action(action / 2, (action % 2) as u8);
    }
    encode_semantic(&h.game, tank as usize, &state, &mut h.semantic);
    h.semantic_buffer[..OBS_DIM].copy_from_slice(&h.semantic.values);
    for i in 0..BULLET_SLOTS {
        h.semantic_buffer[OBS_DIM + i] = h.semantic.bullet_mask[i] as u8 as f32;
    }
    h.semantic_buffer.as_ptr()
}

#[no_mangle]
pub extern "C" fn kf_semantic_observation_len() -> u32 {
    (OBS_DIM + BULLET_SLOTS) as u32
}

/// Encode the schema-24 Hybrid observation for either seat. The returned
/// buffer contains 1028 semantic floats followed by ten bullet-mask floats.
#[no_mangle]
pub unsafe extern "C" fn kf_hybrid_observation(h: *mut Handle, tank: u32) -> *const f32 {
    let h = &mut *h;
    let i = (tank as usize).min(1);
    let history = h.hybrid_history[i];
    encode_duel(
        &h.game,
        i,
        &h.hybrid_prev_pose,
        &h.hybrid_boxes,
        &history,
        &mut h.hybrid_obs[i],
    );
    h.hybrid_dodge[i] = dodge_safety(&h.game, i, DODGE_HORIZON);
    h.hybrid_obs[i].values[DODGE_OFFSET..DODGE_OFFSET + DODGE_DIM]
        .copy_from_slice(&h.hybrid_dodge[i]);
    h.hybrid_buffer[i][..DUEL_OBS_DIM].copy_from_slice(&h.hybrid_obs[i].values);
    for slot in 0..DUEL_BULLET_SLOTS {
        h.hybrid_buffer[i][DUEL_OBS_DIM + slot] =
            h.hybrid_obs[i].bullet_mask[slot] as u8 as f32;
    }
    h.hybrid_buffer[i].as_ptr()
}

#[no_mangle]
pub extern "C" fn kf_hybrid_observation_len() -> u32 {
    (DUEL_OBS_DIM + DUEL_BULLET_SLOTS) as u32
}

#[no_mangle]
pub extern "C" fn kf_hybrid_schema_version() -> u32 {
    OBS_SCHEMA_VERSION
}

#[no_mangle]
pub extern "C" fn kf_hybrid_action_count() -> u32 {
    DUEL_ACTIONS as u32
}

#[cfg(test)]
mod hybrid_tests {
    use super::*;
    use crate::duel_obs::CHANGE_RATE_OFFSET;

    #[test]
    fn browser_history_uses_the_same_frame_clock_as_training() {
        unsafe {
            let handle = kf_new(123, 2);
            kf_set_hybrid_action(handle, 0, 14);
            kf_step(handle);
            assert_eq!((*handle).hybrid_history[0].frames, 1);

            kf_set_hybrid_action(handle, 0, 12);
            kf_step(handle);
            assert_eq!((*handle).hybrid_history[0].frames, 2);
            let observation = kf_hybrid_observation(handle, 0);
            assert_eq!(*observation.add(CHANGE_RATE_OFFSET), 1.0);
            kf_free(handle);
        }
    }
}

#[cfg(any(test, feature = "tas-audit"))]
mod tas_snapshot_tests {
    use super::*;

    /// Debug emits the complete derived structure, including private planner
    /// caches, RNGs, Laika goals, reward anti-farming windows and histories.
    /// Native wall-clock durations are the only deliberately omitted values.
    fn state(handle: &Handle, omit_clock: bool) -> String {
        let mut copy = handle.clone();
        if omit_clock {
            for agent in copy.agents.iter_mut().flatten() {
                agent.clear_snapshot_test_clock_samples();
            }
        }
        format!("{copy:?}")
    }

    fn assert_same_state(expected: &str, actual: &str, frame: usize) {
        if expected != actual {
            let offset = expected.bytes().zip(actual.bytes())
                .position(|(a, b)| a != b).unwrap_or(expected.len().min(actual.len()));
            panic!("full snapshot state differs at replay frame {frame}, byte {offset}");
        }
    }

    unsafe fn advance(handle: *mut Handle, frame: usize) -> (u32, Vec<u32>, String) {
        // Populate action-history and both observation caches as the browser
        // does, even when MPC/Laika supplies the actual physical controls.
        kf_set_hybrid_action(handle, 0, ((frame * 7 + 3) % DUEL_ACTIONS) as u32);
        kf_set_hybrid_action(handle, 1, ((frame * 5 + 2) % DUEL_ACTIONS) as u32);
        let flags = kf_step(handle);
        kf_semantic_observation(handle, 0, ((frame * 13) % 258) as i32);
        kf_hybrid_observation(handle, 0);
        kf_hybrid_observation(handle, 1);
        let h = &*handle;
        // Explicit per-scalar IEEE bits, not a hash of render state.
        let render = h.render.iter().map(|value| value.to_bits()).collect();
        (flags, render, state(h, true))
    }

    unsafe fn configured_handle() -> *mut Handle {
        let handle = kf_new(20261111, 2);
        kf_attach_mpc(handle, 0, 418, 32, 0);
        kf_set_mpc_delay(handle, 0, 3);
        // Small but real search, keeping the regression test inexpensive.
        let agent = (&mut (*handle).agents)[0].as_mut().unwrap();
        agent.horizon = 6;
        agent.max_flight_frames = 12.0;
        for frame in 0..12 {
            advance(handle, frame);
        }
        assert_eq!((&(*handle).agent_queue)[0].len(), 3);
        assert!((&(*handle).agents)[0].as_ref().unwrap().telemetry().cached_target_cells > 0);
        assert!((&(*handle).game.ais)[1].is_some());
        assert!((*handle).hybrid_history[0].frames > 0);
        handle
    }

    #[cfg_attr(test, test)]
    pub(super) fn tas_snapshot_replays_mpc_laika_delay_and_hidden_state_repeatedly() {
        unsafe {
            assert_eq!(kf_tas_version(), 1);
            let handle = configured_handle();
            let snapshot = kf_snapshot(handle);
            assert!(!snapshot.is_null());
            let saved = state(&*handle, false);
            let expected: Vec<_> = (12..36).map(|frame| advance(handle, frame)).collect();
            // An alternate branch changes inputs, RNG, queues, tuning, reward
            // profile and histories. Restoring must remove every one of them.
            kf_set_mpc_delay(handle, 0, 0);
            kf_reward_set_profile(handle, 2);
            (*handle).game.rng.random();
            (*handle).hybrid_history[0].record(8);
            (&mut (*handle).agents)[0].as_mut().unwrap().tuning.suicide_fire_penalty = -91.0;
            advance(handle, 91);
            for replay in 0..2 {
                assert_eq!(kf_restore(handle, snapshot), 1);
                assert_same_state(&saved, &state(&*handle, false), replay);
                for (offset, (flags, render, all_fields)) in expected.iter().enumerate() {
                    let actual = advance(handle, offset + 12);
                    assert_eq!(*flags, actual.0, "event flags at {offset}");
                    assert_eq!(*render, actual.1, "render bits at {offset}");
                    assert_same_state(all_fields, &actual.2, offset);
                }
            }
            kf_snapshot_free(snapshot);
            kf_free(handle);
        }
    }

    #[cfg_attr(test, test)]
    pub(super) fn tas_snapshot_replays_across_round_reset_and_into_other_handle() {
        unsafe {
            let handle = configured_handle();
            // Exercise the real reset/setup_battle path next frame, including
            // map generation and recreation of the Laika controller.
            (*handle).game.reset_count = 1;
            let round = (*handle).game.round_number;
            let snapshot = kf_snapshot(handle);
            let expected: Vec<_> = (12..20).map(|frame| advance(handle, frame)).collect();
            assert_eq!((*handle).game.round_number, round + 1);
            assert_ne!(expected[0].0 & 1, 0, "must actually cross NewRound");
            let other = kf_new(7, 0);
            for _ in 0..2 {
                assert_eq!(kf_restore(other, snapshot), 1);
                assert_same_state(&state(&(*snapshot).handle, false), &state(&*other, false), 0);
                for (offset, (flags, render, all_fields)) in expected.iter().enumerate() {
                    let actual = advance(other, offset + 12);
                    assert_eq!(*flags, actual.0);
                    assert_eq!(*render, actual.1);
                    assert_same_state(all_fields, &actual.2, offset);
                }
            }
            // Snapshot ownership is independent of the original handle.
            kf_free(handle);
            assert_eq!(kf_restore(other, snapshot), 1);
            kf_snapshot_free(snapshot);
            kf_free(other);
        }
    }

    #[cfg_attr(test, test)]
    pub(super) fn tas_snapshot_null_arguments_are_rejected_without_allocation() {
        unsafe {
            assert!(kf_snapshot(std::ptr::null()).is_null());
            assert_eq!(kf_restore(std::ptr::null_mut(), std::ptr::null()), 0);
            let handle = kf_new(1, 0);
            assert_eq!(kf_restore(handle, std::ptr::null()), 0);
            let snapshot = kf_snapshot(handle);
            assert_eq!(kf_restore(std::ptr::null_mut(), snapshot), 0);
            kf_snapshot_free(std::ptr::null_mut());
            kf_snapshot_free(snapshot);
            kf_free(handle);
        }
    }

    #[cfg_attr(test, test)]
    pub(super) fn tas_snapshot_detects_hidden_changes_with_identical_render() {
        unsafe {
            let handle = configured_handle();
            let snapshot = kf_snapshot(handle);
            let saved = state(&*handle, false);
            let render: Vec<_> = (*handle).render.iter().map(|v| v.to_bits()).collect();
            (*handle).hybrid_history[0].record(8);
            (*handle).game.rng.random();
            // A render-only validator would incorrectly report equality.
            assert_eq!(render, (*handle).render.iter().map(|v| v.to_bits()).collect::<Vec<_>>());
            assert_ne!(saved, state(&*handle, false));
            assert_eq!(kf_restore(handle, snapshot), 1);
            assert_same_state(&saved, &state(&*handle, false), 0);
            kf_snapshot_free(snapshot);
            kf_free(handle);
        }
    }
}

/// Run the exact native snapshot regressions in a separate audit-only WASM.
/// An assertion failure traps; production builds do not export this function.
#[cfg(feature = "tas-audit")]
#[no_mangle]
pub extern "C" fn kf_tas_audit_run(case: u32) -> u32 {
    match case {
        0 => tas_snapshot_tests::tas_snapshot_replays_mpc_laika_delay_and_hidden_state_repeatedly(),
        1 => tas_snapshot_tests::tas_snapshot_replays_across_round_reset_and_into_other_handle(),
        2 => tas_snapshot_tests::tas_snapshot_null_arguments_are_rejected_without_allocation(),
        3 => tas_snapshot_tests::tas_snapshot_detects_hidden_changes_with_identical_render(),
        _ => return 0,
    }
    1
}
