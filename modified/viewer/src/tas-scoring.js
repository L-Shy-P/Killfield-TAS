/** 依据策略网络的 18 动作权重分布（logits）与 T0.5 / T0.8r2 内置 WDL 局势评估头，
 *  对玩家在每一帧的实际操作进行综合打分，并严格解耦为：
 *    1) 9 种位移+旋转组合的 9 档完整评价体系（T1 最佳 … T9 大错）
 *    2) 2 种射击状态（开火 / 停火）的独立评价（基于当前走位条件下的开火概率与权重差）
 *    3) 当存在 WDL 局势胜率评估且当前已陷入绝境（胜率 < 24%）时，即使选出当帧相对最高分
 *       的操作也会诚实标为「最优」（< 100 分），区分“相对最优解”与“绝对满分好招”。
 *  完全复用现有模型权重与同一次前向推理输出，零额外模型加载。
 */
import { r21ActionToMask, r21MaskToAction } from './r21.js?v=tas-release-20261205d';

export const SCORE_GRADES = Object.freeze([
  { id: 'best',       min: 100, symbol: '★',  zh: '最佳', en: 'Best' },
  { id: 'great',      min: 80,  symbol: '优', zh: '优秀', en: 'Great' },
  { id: 'good',       min: 62,  symbol: '良', zh: '良好', en: 'Good' },
  { id: 'inaccuracy', min: 45,  symbol: '?!', zh: '偏弱', en: 'Weak' },
  { id: 'mistake',    min: 28,  symbol: '?',  zh: '失误', en: 'Mistake' },
  { id: 'blunder',    min: 0,   symbol: '??', zh: '极差', en: 'Blunder' },
]);

/** 9 档走位+旋转评价等级（T1–T9），精确对应 9 种位移/转向组合。 */
export const MOVE_TIERS = Object.freeze([
  { tier: 1, id: 't1', min: 100, symbol: '★',  zh: '最佳', en: 'Best' },
  { tier: 2, id: 't2', min: 90,  symbol: '◎',  zh: '极佳', en: 'Prime' },
  { tier: 3, id: 't3', min: 78,  symbol: '优', zh: '优秀', en: 'Great' },
  { tier: 4, id: 't4', min: 66,  symbol: '良', zh: '良好', en: 'Good' },
  { tier: 5, id: 't5', min: 54,  symbol: '稳', zh: '稳健', en: 'Steady' },
  { tier: 6, id: 't6', min: 42,  symbol: '平', zh: '尚可', en: 'Fair' },
  { tier: 7, id: 't7', min: 30,  symbol: '?!', zh: '偏弱', en: 'Weak' },
  { tier: 8, id: 't8', min: 16,  symbol: '?',  zh: '失误', en: 'Mistake' },
  { tier: 9, id: 't9', min: 0,   symbol: '??', zh: '极差', en: 'Blunder' },
]);

/** 9 种位移+旋转组合（索引 0..8 与 r21Action = move * 2 + fire 严格一致）。 */
export const MOVE_COMBOS = Object.freeze([
  { index: 0, mask: 6,  glyph: '↓←', arrow: '↙', zh: '后退左转', en: 'Back + Left',  row: 2, col: 0 },
  { index: 1, mask: 2,  glyph: '↓',  arrow: '↓', zh: '后退',     en: 'Back',         row: 2, col: 1 },
  { index: 2, mask: 10, glyph: '↓→', arrow: '↘', zh: '后退右转', en: 'Back + Right', row: 2, col: 2 },
  { index: 3, mask: 4,  glyph: '←',  arrow: '←', zh: '原地左转', en: 'Turn Left',    row: 1, col: 0 },
  { index: 4, mask: 0,  glyph: '∅',  arrow: '∅', zh: '原地静止', en: 'Hold / Idle',  row: 1, col: 1 },
  { index: 5, mask: 8,  glyph: '→',  arrow: '→', zh: '原地右转', en: 'Turn Right',   row: 1, col: 2 },
  { index: 6, mask: 5,  glyph: '↑←', arrow: '↖', zh: '前进左转', en: 'Fwd + Left',   row: 0, col: 0 },
  { index: 7, mask: 1,  glyph: '↑',  arrow: '↑', zh: '前进',     en: 'Forward',      row: 0, col: 1 },
  { index: 8, mask: 9,  glyph: '↑→', arrow: '↗', zh: '前进右转', en: 'Fwd + Right',  row: 0, col: 2 },
]);

/** 3×3 空间排布顺序（上行 ↑← ↑ ↑→，中行 ← · →，下行 ↓← ↓ ↓→）。 */
export const MOVE_GRID_ORDER = Object.freeze([6, 7, 8, 3, 4, 5, 0, 1, 2]);

const MOVE_RANK_CAPS = Object.freeze([100, 98, 95, 91, 86, 80, 73, 64, 52]);
const GRADE_BY_ID = Object.fromEntries(SCORE_GRADES.map(g => [g.id, g]));
const MOVE_TIER_BY_ID = Object.fromEntries(MOVE_TIERS.map(t => [t.id, t]));

export function gradeMeta(id) {
  return GRADE_BY_ID[id] ?? GRADE_BY_ID.good;
}

export function moveTierMeta(tierOrId) {
  if (typeof tierOrId === 'number') {
    return MOVE_TIERS[Math.max(0, Math.min(MOVE_TIERS.length - 1, tierOrId - 1))];
  }
  return MOVE_TIER_BY_ID[tierOrId] ?? MOVE_TIERS[4];
}

function tierForMoveScore(score) {
  for (const tier of MOVE_TIERS) {
    if (score >= tier.min) return tier;
  }
  return MOVE_TIERS[MOVE_TIERS.length - 1];
}

function logSumExp2(a, b) {
  const hi = a >= b ? a : b;
  const lo = a >= b ? b : a;
  return hi + Math.log1p(Math.exp(lo - hi));
}

function sigmoid(x) {
  if (x >= 30) return 1;
  if (x <= -30) return 0;
  return 1 / (1 + Math.exp(-x));
}

/** 从 T0.5 WDL 评估头计算综合胜率 ∈ [0, 1]（胜 + 0.5×平/超时）。 */
export function winProbability(evaluation) {
  if (!evaluation || !Number.isFinite(evaluation.win)) return null;
  const win = Math.max(0, Math.min(1, evaluation.win));
  const draw = Math.max(0, Math.min(1, (evaluation.draw ?? 0) + (evaluation.timeout ?? 0)));
  return Math.max(0, Math.min(1, win + 0.5 * draw));
}

/** 绝境局面（WDL 胜率 < 24%）下，即使选出当帧相对最优操作也只是“无奈最优解”，
 *  而非绝对满分 100 分的好招；返回当前局面的合理最高分上限。 */
export function bestMoveScoreCap(winProb) {
  if (winProb === null || !Number.isFinite(winProb) || winProb >= 0.24) return 100;
  return Math.max(78, Math.min(96, Math.round(78 + (winProb / 0.24) * 18)));
}

/** 独立评估 9 种走位+旋转组合（9 档全评）与 2 种射击状态（开火 vs 停火）。 */
export function evaluateMovementAndFire(entry, actualMask = null, nextEntry = null) {
  if (!entry || !entry.logits || entry.logits.length < 18) return null;
  const logits = entry.logits;
  for (let i = 0; i < 18; i++) {
    if (!Number.isFinite(logits[i])) return null;
  }

  const winProb = winProbability(entry.eval);
  const nextWinProb = winProbability(nextEntry?.eval);
  const winDelta = winProb !== null && nextWinProb !== null ? nextWinProb - winProb : null;
  const bestCap = bestMoveScoreCap(winProb);
  const bestCapped = bestCap < 100;

  const bestAction = r21MaskToAction((entry.mask ?? 0) & 31);
  const bestMove = Math.floor(bestAction / 2);
  const bestFire = bestAction & 1;
  const hasActual = actualMask != null;
  const actualAction = hasActual ? r21MaskToAction(actualMask & 31) : bestAction;
  const actualMove = Math.floor(actualAction / 2);
  const actualFire = actualAction & 1;

  // 1) Marginal movement logits M[m] = logSumExp(L[2m], L[2m + 1]), decoupled from fire bias.
  const moveLogits = new Float64Array(9);
  let maxMoveLogit = -Infinity;
  for (let m = 0; m < 9; m++) {
    const v = logSumExp2(logits[m * 2], logits[m * 2 + 1]);
    moveLogits[m] = v;
    if (v > maxMoveLogit) maxMoveLogit = v;
  }
  let sumExp = 0;
  const moveProbs = new Float64Array(9);
  for (let m = 0; m < 9; m++) {
    const p = Math.exp(moveLogits[m] - maxMoveLogit);
    moveProbs[m] = p;
    sumExp += p;
  }
  if (sumExp > 0) {
    for (let m = 0; m < 9; m++) moveProbs[m] /= sumExp;
  }

  // Order all 9 movement combos: bestMove is strictly rank 1 (honoring searchOverride),
  // remaining 8 sorted descending by marginal logit.
  const order = [0, 1, 2, 3, 4, 5, 6, 7, 8].sort((a, b) => {
    if (a === bestMove) return -1;
    if (b === bestMove) return 1;
    const diff = moveLogits[b] - moveLogits[a];
    return diff !== 0 ? diff : a - b;
  });
  const rankByMove = new Int8Array(9);
  for (let r = 0; r < 9; r++) rankByMove[order[r]] = r + 1;

  const sortedLogits = Array.from(moveLogits).sort((a, b) => b - a);
  const minMoveLogit = sortedLogits[8];
  const refMoveLogit = Math.max(moveLogits[bestMove], maxMoveLogit);
  const moveSpread = Math.max(3.2, Math.min(17.0, (maxMoveLogit - minMoveLogit) * 0.50));

  const combos = new Array(9);
  for (let m = 0; m < 9; m++) {
    const def = MOVE_COMBOS[m];
    const rank = rankByMove[m];
    let score;
    let tierObj;
    let zhLabel;
    let enLabel;
    if (m === bestMove) {
      score = bestCap;
      tierObj = MOVE_TIERS[0];
      zhLabel = bestCapped ? '最优' : tierObj.zh;
      enLabel = bestCapped ? 'Top' : tierObj.en;
    } else {
      let regret = Math.max(0, (refMoveLogit - moveLogits[m]) / moveSpread);
      if (entry.searchOverride && moveLogits[m] >= moveLogits[bestMove]) {
        regret = Math.max(regret, 0.35);
      }
      const rawScore = Math.round(bestCap * Math.exp(-0.71 * Math.pow(regret, 1.30)));
      const rankCap = Math.min(MOVE_RANK_CAPS[rank - 1], bestCap - 1);
      score = Math.max(0, Math.min(rankCap, rawScore));
      tierObj = tierForMoveScore(score);
      zhLabel = tierObj.zh;
      enLabel = tierObj.en;
    }
    const fDelta = logits[m * 2 + 1] - logits[m * 2];
    const fireGap = Math.abs(fDelta);
    combos[m] = {
      index: m,
      mask: def.mask,
      glyph: def.glyph,
      arrow: def.arrow,
      moveZh: def.zh,
      moveEn: def.en,
      row: def.row,
      col: def.col,
      logit: moveLogits[m],
      prob: moveProbs[m],
      fireProb: sigmoid(fDelta),
      preferredFire: fDelta >= 0 ? 1 : 0,
      fireGap,
      fireStrong: fireGap >= 1.5,
      rank,
      score,
      tier: tierObj.tier,
      grade: tierObj.id,
      symbol: tierObj.symbol,
      zh: zhLabel,
      en: enLabel,
      isBest: m === bestMove,
      bestCapped: m === bestMove && bestCapped,
      isActual: hasActual && m === actualMove,
    };
  }

  // 2) Separate Fire evaluation (conditioned on actualMove, comparing fire=1 vs fire=0).
  const fireOffLogit = logits[actualMove * 2];
  const fireOnLogit = logits[actualMove * 2 + 1];
  const fireDelta = fireOnLogit - fireOffLogit;
  const fireProb = sigmoid(fireDelta);
  const rawPrefFire = fireDelta >= 0 ? 1 : 0;
  const searchForcedFire = !!(entry.searchOverride && actualMove === bestMove && bestFire !== rawPrefFire);
  const preferredFire = actualMove === bestMove && entry.searchOverride ? bestFire : rawPrefFire;

  const evalFireChoice = (choice) => {
    const absDelta = Math.abs(fireDelta);
    const isBestChoice = choice === preferredFire;
    if (isBestChoice) {
      const close = !searchForcedFire && absDelta < 0.6;
      return {
        fire: choice,
        score: 100,
        grade: 'best',
        symbol: close ? '✓' : '★',
        zh: close ? '均可' : '最佳',
        en: close ? 'Close' : 'Best',
        reasonZh: close
          ? (choice ? '开火合理（均可）' : '停火合理（均可）')
          : (choice ? '最佳开火' : '正确停火'),
        reasonEn: close
          ? (choice ? 'Fire OK (close)' : 'Hold OK (close)')
          : (choice ? 'Best fire' : 'Best hold'),
      };
    }
    const effGap = searchForcedFire ? Math.max(absDelta, 4.0) : absDelta;
    const score = Math.max(0, Math.min(96, Math.round(100 * Math.exp(-0.42 * Math.pow(effGap, 1.28)))));
    let grade = 'blunder';
    for (const g of SCORE_GRADES) {
      if (score >= g.min) {
        grade = g.id;
        break;
      }
    }
    const meta = gradeMeta(grade);
    let reasonZh;
    let reasonEn;
    if (choice === 1) {
      // Player fired when AI preferred holding fire.
      reasonZh = grade === 'great' ? '开火均可'
        : grade === 'good' ? '略偏激进'
        : grade === 'inaccuracy' ? '开火偏早'
        : grade === 'mistake' ? '盲目开火'
        : '致命盲射';
      reasonEn = grade === 'great' ? 'Fire OK'
        : grade === 'good' ? 'Slightly eager'
        : grade === 'inaccuracy' ? 'Early fire'
        : grade === 'mistake' ? 'Wasted fire'
        : 'Blunder fire';
    } else {
      // Player held fire when AI preferred firing.
      reasonZh = grade === 'great' ? '停火均可'
        : grade === 'good' ? '略偏保守'
        : grade === 'inaccuracy' ? '错过时机'
        : grade === 'mistake' ? '错失射机'
        : '严重漏射';
      reasonEn = grade === 'great' ? 'Hold OK'
        : grade === 'good' ? 'Slightly passive'
        : grade === 'inaccuracy' ? 'Late fire'
        : grade === 'mistake' ? 'Missed shot'
        : 'Missed kill';
    }
    return {
      fire: choice,
      score,
      grade,
      symbol: meta.symbol,
      zh: meta.zh,
      en: meta.en,
      reasonZh,
      reasonEn,
    };
  };

  const fireOff = evalFireChoice(0);
  const fireOn = evalFireChoice(1);
  const actualFireEval = actualFire ? fireOn : fireOff;

  // Apply WDL win-rate drop penalty to the played move if movement was suboptimal and caused a sharp collapse.
  const chosenMove = combos[actualMove];
  let moveScore = chosenMove.score;
  let moveTier = moveTierMeta(chosenMove.tier);
  let moveZh = chosenMove.zh;
  let moveEn = chosenMove.en;
  if (hasActual && actualMove !== bestMove && winDelta !== null && winDelta < -0.04) {
    const dropPenalty = Math.min(50, Math.round((-winDelta - 0.04) * 240));
    moveScore = Math.max(0, moveScore - dropPenalty);
    if (winDelta <= -0.14) moveScore = Math.min(moveScore, 15);
    moveTier = tierForMoveScore(moveScore);
    moveZh = moveTier.zh;
    moveEn = moveTier.en;
  }

  return {
    move: {
      index: actualMove,
      mask: chosenMove.mask,
      glyph: chosenMove.glyph,
      arrow: chosenMove.arrow,
      moveZh: chosenMove.moveZh,
      moveEn: chosenMove.moveEn,
      score: moveScore,
      tier: moveTier.tier,
      grade: moveTier.id,
      symbol: moveTier.symbol,
      zh: moveZh,
      en: moveEn,
      rank: chosenMove.rank,
      bestCap,
      bestCapped,
      bestIndex: bestMove,
      bestMask: r21ActionToMask(bestMove * 2) & 15,
      bestGlyph: MOVE_COMBOS[bestMove].glyph,
      combos,
    },
    fire: {
      actual: actualFire,
      preferred: preferredFire,
      bestOverall: bestFire,
      prob: fireProb,
      delta: fireDelta,
      score: actualFireEval.score,
      grade: actualFireEval.grade,
      symbol: actualFireEval.symbol,
      zh: actualFireEval.zh,
      en: actualFireEval.en,
      reasonZh: actualFireEval.reasonZh,
      reasonEn: actualFireEval.reasonEn,
      choices: { off: fireOff, on: fireOn },
    },
    winProb,
    nextWinProb,
    winDelta,
    bestCap,
    bestCapped,
  };
}

/** 利用当前帧 18 动作 logits（及可选的下一帧 T0.5 / T0.8r2 WDL 评估）为 actualMask 打分。
 *  保留原综合评分字段完全兼容，同时附带独立的 move（9 档全评）与 fire（独立射击评价）。
 *  返回 null 表示该 AI 来源未提供 18 维权重分布（如 Neon / Laika / Killfield）。
 */
export function scoreAction(entry, actualMask, nextEntry = null) {
  if (!entry || actualMask == null || !entry.logits || entry.logits.length < 18) return null;
  const logits = entry.logits;
  const bestAction = r21MaskToAction(entry.mask & 31);
  const actualAction = r21MaskToAction(actualMask & 31);
  const winProb = winProbability(entry.eval);
  const nextWinProb = winProbability(nextEntry?.eval);
  const winDelta = winProb !== null && nextWinProb !== null ? nextWinProb - winProb : null;
  const bestCap = bestMoveScoreCap(winProb);
  const bestCapped = bestCap < 100;
  const split = evaluateMovementAndFire(entry, actualMask, nextEntry);
  if (!split) return null;

  if (actualAction === bestAction) {
    return {
      score: bestCap,
      grade: 'best',
      symbol: '★',
      rank: 1,
      regret: 0,
      winProb,
      nextWinProb,
      winDelta,
      bestCap,
      bestCapped,
      searchOverride: !!entry.searchOverride,
      source: entry.source,
      move: split.move,
      fire: split.fire,
    };
  }

  let top1 = -Infinity;
  const sorted = [];
  for (let i = 0; i < 18; i++) {
    const v = logits[i];
    if (!Number.isFinite(v)) return null;
    if (v > top1) top1 = v;
    sorted.push(v);
  }
  sorted.sort((a, b) => b - a);
  const actualLogit = logits[actualAction];
  const bestLogit = logits[bestAction];
  const med = sorted[8];

  let strictlyBetter = 0;
  for (let i = 0; i < 18; i++) {
    if (logits[i] > actualLogit) strictlyBetter++;
  }
  let rank = strictlyBetter + 1;
  if (entry.searchOverride && rank === 1) rank = 2;

  const refLogit = Math.max(bestLogit, top1);
  const spread = Math.max(4, top1 - med);
  let regret = Math.max(0, (refLogit - actualLogit) / spread);
  // 若搜索安全/结算层显式否决了原策略头动作，偏离搜索选择至少视为明显偏差。
  if (entry.searchOverride) regret = Math.max(regret, 0.45);

  const regretScore = bestCap * Math.exp(-1.15 * Math.pow(regret, 1.35));
  const rankCap = Math.min(bestCap - 1, rank <= 2 ? 96
    : rank <= 4 ? 88
    : rank <= 7 ? 74
    : rank <= 10 ? 58
    : rank <= 13 ? 42
    : 28);
  let score = Math.min(rankCap, Math.round(regretScore));

  // WDL 局势胜率骤降罚分：未走最佳且单帧胜率暴跌，锁定真正的致命大错。
  if (winDelta !== null && winDelta < -0.04) {
    const dropPenalty = Math.min(55, Math.round((-winDelta - 0.04) * 260));
    score = Math.max(0, score - dropPenalty);
  }
  score = Math.max(0, Math.min(bestCap - 1, score));

  let grade = 'blunder';
  if (winDelta !== null && winDelta <= -0.14) {
    grade = 'blunder';
    score = Math.min(score, 27);
  } else {
    for (const tier of SCORE_GRADES) {
      if (score >= tier.min) {
        grade = tier.id;
        break;
      }
    }
  }

  return {
    score,
    grade,
    symbol: gradeMeta(grade).symbol,
    rank,
    regret,
    winProb,
    nextWinProb,
    winDelta,
    bestCap,
    bestCapped,
    searchOverride: !!entry.searchOverride,
    source: entry.source,
    move: split.move,
    fire: split.fire,
  };
}

/** 汇总单局某一席位的全部已评分帧，生成均分、各评级计数与失误跳转索引。 */
export function summarizeScores(items) {
  const counts = { best: 0, great: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
  const badFrames = [];
  const blunderFrames = [];
  let sum = 0;
  let moveSum = 0;
  let fireSum = 0;
  let splitCount = 0;
  let count = 0;
  let worst = null;
  let hasEval = false;

  for (const item of items) {
    if (!item?.result) continue;
    const { frame, result } = item;
    count++;
    sum += result.score;
    if (result.move && result.fire) {
      moveSum += result.move.score;
      fireSum += result.fire.score;
      splitCount++;
    }
    counts[result.grade] = (counts[result.grade] ?? 0) + 1;
    if (result.winProb !== null) hasEval = true;
    if (result.grade === 'blunder') {
      blunderFrames.push(frame);
      badFrames.push(frame);
    } else if (result.grade === 'mistake') {
      badFrames.push(frame);
    }
    if (!worst || result.score < worst.score ||
        (result.score === worst.score && (result.winDelta ?? 0) < (worst.winDelta ?? 0))) {
      worst = { frame, ...result };
    }
  }

  return {
    count,
    average: count ? Math.round((sum / count) * 10) / 10 : null,
    moveAverage: splitCount ? Math.round((moveSum / splitCount) * 10) / 10 : null,
    fireAverage: splitCount ? Math.round((fireSum / splitCount) * 10) / 10 : null,
    counts,
    worst,
    blunderFrames,
    badFrames,
    hasEval,
  };
}

/** 查找离 currentFrame 最近的前/后一个失误帧（优先 blunder，若无则回退 mistake）。 */
export function adjacentIssueFrame(summary, currentFrame, direction) {
  if (!summary) return null;
  const list = summary.blunderFrames.length ? summary.blunderFrames : summary.badFrames;
  if (!list.length) return null;
  if (direction > 0) {
    const next = list.find(f => f > currentFrame);
    return next ?? list[0];
  }
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] < currentFrame) return list[i];
  }
  return list[list.length - 1];
}
