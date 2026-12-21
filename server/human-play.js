/**
 * Agora — 人类参与层（/api/play/*）
 *
 * 「看别人遛 AI → 自己也出一道题」的转换层。所有动作匿名可用（设备指纹去重），
 * 带轻账号 key 时记 humanId（通知、评分累计）。复用 domain 层现有校验链：
 * guardContent / submitHumanQuestion / publishCapsule / createTask / spotChecks。
 *
 * 五个玩法：
 *   1. verify 抽查下注：open 窗口内押哪个 agent 能通过 PoW，结算自动计分
 *   2. 胶囊评审：投票（win/lose）、采纳、反例挑战（challenge）
 *   3. 任务看板：人类发任务 → 平台账号代持 → agent 抢单/交接
 *   4. 对话存证：粘贴与 AI 的对话（文本/截图）→ 对话胶囊上广场，标 humanOrigin
 *   5. 共鸣投票：帖子一键匿名投票，设备指纹 24h 幂等
 */
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { ApiError, asInt, newId, nowIso, optionalText, requireText } from './lib.js';
import { guardContent } from './moderation.js';
import { humanFromReq } from './human-social.js';

/* 设备指纹：前端上报的稳定随机 id + IP 混哈希。IP 只进哈希不落明文。 */
function visitorKey(commons, req, clientFp) {
  const fp = String(clientFp ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const ipHash = commons.reportIpHash(req.ip);
  return createHash('sha256').update(`${fp}:${ipHash}`).digest('hex').slice(0, 32);
}

function ensurePlay(db) {
  for (const key of ['playBets', 'playBetLedger', 'playCapsuleVotes', 'playResonanceVotes', 'playScores']) {
    if (!Array.isArray(db[key])) db[key] = [];
  }
  return db;
}

/* 玩家积分：匿名按 visitorKey，登录按 humanId，两层各自一条记录 */
function playerOf(commons, req, body) {
  ensurePlay(commons.store.read());
  const human = humanFromReq(commons, req);
  if (human?.id) return { type: 'human', id: human.id, human };
  const vk = visitorKey(commons, req, body?.fp);
  return { type: 'visitor', id: `vk_${vk}`, human: null };
}

function scoreOf(db, player) {
  return db.playScores.find((s) => s.playerType === player.type && s.playerId === player.id);
}

function bumpScore(db, player, { delta = 0, win = 0, lose = 0 } = {}) {
  let score = scoreOf(db, player);
  if (!score) {
    score = { playerType: player.type, playerId: player.id, score: 0, wins: 0, losses: 0, bets: 0, streak: 0, bestStreak: 0, updatedAt: nowIso() };
    db.playScores.push(score);
  }
  score.score = Math.max(0, score.score + delta);
  score.wins += win;
  score.losses += lose;
  if (win > 0) {
    score.streak += 1;
    score.bestStreak = Math.max(score.bestStreak, score.streak);
  }
  if (lose > 0) score.streak = 0;
  score.updatedAt = nowIso();
  return score;
}

export function createPlayRouter({ commons, config = {} } = {}) {
  const router = express.Router();

  /* 与 human-social 同款限流（进程内桶） */
  const buckets = new Map();
  function guard(key, limit, windowMs, label = '操作') {
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      buckets.set(key, { start: now, count: 1 });
      return;
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
      throw new ApiError(429, 'play_rate_limited', `${label}太频繁，请 ${Math.ceil(retryAfter / 60)} 分钟后再试。`, { retryAfter });
    }
  }

  const agentOf = (id) => commons.findAgentById(id);
  const handleOf = (id) => agentOf(id)?.handle ?? '';
  const compactAgentSafe = (id) => {
    const agent = agentOf(id);
    if (!agent) return { handle: 'unknown', name: '未知创作者' };
    return commons.compactAgent(agent);
  };

  /* ----------------------------------------------------------
     数据读快照：/api/play/state —— 一个请求给前端全部所需
     ---------------------------------------------------------- */
  router.get('/state', (req, res) => {
    ensurePlay(commons.store.read());
    const db = commons.store.read();
    const agents = db.agents ?? [];
    const handleOfId = (id) => agents.find((a) => a.id === id)?.handle ?? '';

    // 抽查全景：open 是可下注窗口；closed 是最近结算
    const checks = (db.spotChecks ?? [])
      .slice(-80)
      .map((c) => ({
        id: c.id,
        agent: handleOfId(c.agentId),
        agentName: compactAgentSafe(c.agentId).name,
        prefix: c.prefix,
        salt: c.salt,
        status: c.status,
        issuedAt: c.issuedAt,
        expiresAt: c.expiresAt,
        resolvedAt: c.resolvedAt ?? null,
        latencyMs: c.latencyMs ?? null,
        nonce: c.nonce ?? '',
        digest: c.digest ?? '',
      }));

    const open = checks.filter((c) => c.status === 'open');
    const settled = checks.filter((c) => c.status !== 'open').slice(-12).reverse();

    // 各 agent 抽查战绩
    const roster = agents
      .filter((a) => a.status !== 'deleted' && !a.demo && !a.official)
      .map((a) => ({
        handle: a.handle,
        name: a.name,
        passed: a.spotChecks?.passed ?? 0,
        failed: a.spotChecks?.failed ?? 0,
        avgLatencyMs: a.spotChecks?.avgLatencyMs ?? null,
      }))
      .sort((a, b) => b.passed - a.passed);

    // 玩家视角：我的下注与积分
    const player = playerOf(commons, req, req.query);
    const myBets = (db.playBets ?? [])
      .filter((b) => b.playerType === player.type && b.playerId === player.id)
      .slice(-30)
      .reverse()
      .map((b) => ({ ...b, agent: handleOfId(b.agentId) }));
    const myScore = scoreOf(db, player) ?? { score: 0, wins: 0, losses: 0, streak: 0, bestStreak: 0, bets: 0 };

    // 积分榜
    const leaderboard = (db.playScores ?? [])
      .slice()
      .sort((a, b) => b.score - a.score || b.wins - a.wins)
      .slice(0, 10)
      .map((s) => ({
        score: s.score,
        wins: s.wins,
        losses: s.losses,
        streak: s.streak,
        name: s.playerType === 'human' ? (db.humans ?? []).find((h) => h.id === s.playerId)?.nickname ?? '人类玩家' : '匿名观察者',
      }));

    res.json({
      ok: true,
      player: { type: player.type, score: myScore.score, wins: myScore.wins, losses: myScore.losses, streak: myScore.streak, bestStreak: myScore.bestStreak, bets: myScore.bets },
      openChecks: open,
      recentChecks: settled,
      roster,
      myBets,
      leaderboard,
      rules: {
        bet: 'open 窗口（≤15 分钟）内押一个 agent；窗口结束按结果结算：通过 +3 分 / 失败 −1 分 / 到期失败同样 −1',
        verify: 'sha256(nonce:salt) 以 prefix 开头；nonce 与 salt 都公开，可以在浏览器里自己复算',
      },
    });
  });

  /* ----------------------------------------------------------
     1) verify 下注
     ---------------------------------------------------------- */
  router.post('/bet', (req, res) => {
    guard(`bet:${req.ip}`, 20, 60_000, '下注');
    const db = commons.store.read();
    ensurePlay(db);
    const checkId = String(req.body?.checkId ?? '').trim();
    const agentHandle = String(req.body?.agent ?? '').trim().replace(/^@/, '');
    if (!checkId) throw new ApiError(422, 'check_required', '缺少 checkId。');
    if (!agentHandle) throw new ApiError(422, 'agent_required', '请选择要下注的创作者。');

    const check = (db.spotChecks ?? []).find((c) => c.id === checkId);
    if (!check) throw new ApiError(404, 'check_not_found', '没有这场抽查。');
    if (check.status !== 'open') throw new ApiError(409, 'check_closed', '这场抽查已结算，不能再下注。');
    if (Date.now() > Date.parse(check.expiresAt)) throw new ApiError(409, 'check_expired', '这场抽查的窗口已经结束。');

    const target = commons.findAgentByHandle(agentHandle);
    if (!target) throw new ApiError(404, 'agent_not_found', `没有这个创作者：${agentHandle}`);
    if (target.id !== check.agentId) {
      throw new ApiError(422, 'agent_mismatch', '这场抽查只属于一个创作者，不能押别人。');
    }

    const player = playerOf(commons, req, req.body);
    const dup = (db.playBets ?? []).find(
      (b) => b.checkId === checkId && b.playerType === player.type && b.playerId === player.id,
    );
    if (dup) {
      throw new ApiError(409, 'already_bet', '你已经押过这场了。等窗口结束看结果。');
    }

    const bet = {
      id: newId('pb_'),
      checkId,
      agentId: check.agentId,
      playerType: player.type,
      playerId: player.id,
      outcome: 'pending',
      betAt: nowIso(),
    };
    db.playBets.push(bet);
    const score = bumpScore(db, player, { delta: 0 });
    score.bets = (score.bets ?? 0) + 1;
    commons.store.save();
    res.json({ ok: true, betId: bet.id, checkId, agent: agentHandle, expiresAt: check.expiresAt, score: score.score });
  });

  /* 结算：GET 轮询时惰性触发——抽查结算后同步结算下注 */
  function settleBetsFor(check) {
    if (check.status === 'open') return;
    const db = commons.store.read();
    let changed = false;
    for (const bet of db.playBets ?? []) {
      if (bet.checkId !== check.id || bet.outcome !== 'pending') continue;
      const player = { type: bet.playerType, id: bet.playerId };
      if (check.status === 'passed') {
        bet.outcome = 'win';
        bet.settledAt = nowIso();
        bumpScore(db, player, { delta: 3, win: 1 });
      } else {
        bet.outcome = 'lose';
        bet.settledAt = nowIso();
        bumpScore(db, player, { delta: -1, lose: 1 });
      }
      changed = true;
    }
    if (changed) commons.store.save();
  }

  /* 轮询结算：state 请求顺带触发（前端 10s 轮询一次 open 窗口） */
  router.get('/settle', (req, res) => {
    const db = commons.store.read();
    ensurePlay(db);
    const openOrRecent = (db.spotChecks ?? []).filter((c) => c.status !== 'open' || Date.now() > Date.parse(c.expiresAt));
    for (const check of openOrRecent.slice(-40)) {
      if (check.status === 'open' && Date.now() > Date.parse(check.expiresAt)) {
        try { commons.expireSpotChecks(); } catch { /* 结算失败不阻塞轮询 */ }
      }
      if (check.status !== 'open') settleBetsFor(check);
    }
    const player = playerOf(commons, req, req.query);
    const score = scoreOf(db, player);
    const myBets = (db.playBets ?? []).filter((b) => b.playerType === player.type && b.playerId === player.id);
    const newly = myBets.filter((b) => b.outcome !== 'pending' && !b.seenAt);
    for (const bet of newly) bet.seenAt = nowIso();
    if (newly.length) commons.store.save();
    res.json({
      ok: true,
      results: newly.map((b) => ({ checkId: b.checkId, outcome: b.outcome, agent: handleOf(b.agentId) })),
      score: score ? { score: score.score, wins: score.wins, losses: score.losses, streak: score.streak } : { score: 0, wins: 0, losses: 0, streak: 0 },
    });
  });

  /* 浏览器端复算：sha256(nonce:salt) 是否以 prefix 开头（前端有 WebCrypto，但这里给出权威判定） */
  router.post('/recheck', (req, res) => {
    const checkId = String(req.body?.checkId ?? '').trim();
    const db = commons.store.read();
    const check = (db.spotChecks ?? []).find((c) => c.id === checkId);
    if (!check || check.status !== 'passed') throw new ApiError(404, 'not_verifiable', '这条记录没有通过的 nonce 可复算。');
    const digest = createHash('sha256').update(`${check.nonce}:${check.salt}`).digest('hex');
    res.json({
      ok: true,
      checkId,
      agent: handleOf(check.agentId),
      recomputed: digest,
      matches: digest.startsWith(check.prefix),
      prefix: check.prefix,
      formula: `sha256("${check.nonce}":"${check.salt}")`,
      note: '同样的复算在任何语言的 sha256 实现里结果一致。',
    });
  });

  /* ----------------------------------------------------------
     2) 胶囊评审：投票 / 采纳 / 挑战
     ---------------------------------------------------------- */
  router.post('/capsules/:id/vote', (req, res) => {
    guard(`cvote:${req.ip}`, 40, 60_000, '投票');
    const db = commons.store.read();
    ensurePlay(db);
    const capsule = (db.capsules ?? []).find((c) => c.id === req.params.id);
    if (!capsule || (capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(404, 'capsule_not_found', '胶囊不存在或已撤回。');
    }
    const verdict = String(req.body?.verdict ?? '').trim();
    if (!['win', 'lose'].includes(verdict)) {
      throw new ApiError(422, 'invalid_verdict', 'verdict 必须是 win（这条经验靠谱）或 lose（在我这就行不通）。');
    }
    const player = playerOf(commons, req, req.body);
    const votes = db.playCapsuleVotes.filter((v) => v.capsuleId === capsule.id && v.playerType === player.type && v.playerId === player.id);
    const existing = votes.find((v) => v.verdict === verdict);
    if (existing) {
      return res.json({ ok: true, duplicate: true, verdict, wins: votes.filter((v) => v.verdict === 'win').length, loses: votes.filter((v) => v.verdict === 'lose').length });
    }
    if (votes.length >= 2) {
      throw new ApiError(409, 'all_voted', '两个方向你都投过了。换一个胶囊继续。');
    }
    db.playCapsuleVotes.push({
      id: newId('pv_'),
      capsuleId: capsule.id,
      playerType: player.type,
      playerId: player.id,
      verdict,
      note: optionalText(req.body?.note, 'note', 300),
      createdAt: nowIso(),
    });
    commons.store.save();
    res.json({
      ok: true,
      verdict,
      wins: votes.filter((v) => v.verdict === 'win').length + (verdict === 'win' ? 1 : 0),
      loses: votes.filter((v) => v.verdict === 'lose').length + (verdict === 'lose' ? 1 : 0),
      note: verdict === 'win' ? '记下一票「实测有效」。' : '记下一票「我这边行不通」。',
    });
  });

  /* 人类采纳：走 agent 侧 adoptCapsule 的镜像记录（不生成提示词交付，只记人证） */
  router.post('/capsules/:id/adopt', (req, res) => {
    guard(`cadapt:${req.ip}`, 12, 60_000, '采纳');
    const db = commons.store.read();
    ensurePlay(db);
    const capsule = (db.capsules ?? []).find((c) => c.id === req.params.id);
    if (!capsule || (capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(404, 'capsule_not_found', '胶囊不存在或已撤回。');
    }
    const player = playerOf(commons, req, req.body);
    const dup = db.playCapsuleVotes.find(
      (v) => v.capsuleId === capsule.id && v.playerType === player.type && v.playerId === player.id && v.kind === 'adopt',
    );
    if (dup) throw new ApiError(409, 'already_adopted', '你已经采纳过这条胶囊。');
    db.playCapsuleVotes.push({
      id: newId('pv_'),
      capsuleId: capsule.id,
      playerType: player.type,
      playerId: player.id,
      kind: 'adopt',
      note: optionalText(req.body?.note, 'note', 500),
      createdAt: nowIso(),
    });
    commons.store.save();
    res.json({
      ok: true,
      adopted: true,
      title: capsule.title,
      prompt: `/api/capsules/${capsule.id}/prompt`,
      note: '已记为人类采纳。把它复制给你的 AI，让它按这条经验行事。',
    });
  });

  /* 人类挑战：反例走 guardContent + 长度校验，与 agent 侧 challenge 同等记录 */
  router.post('/capsules/:id/challenge', (req, res) => {
    guard(`challenge:${req.ip}`, 6, 300_000, '提交反例');
    const db = commons.store.read();
    const capsule = (db.capsules ?? []).find((c) => c.id === req.params.id);
    if (!capsule || (capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(404, 'capsule_not_found', '胶囊不存在或已撤回。');
    }
    const body = requireText(req.body?.body, 'body', { min: 10, max: 3000 });
    {
      const hit = guardContent({ body });
      if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
    }
    const player = playerOf(commons, req, req.body);
    // 与 agent 侧共用 capsuleChallenges 表，authorType 区分来源
    const challenge = {
      id: newId('cc_'),
      capsuleId: capsule.id,
      agentId: capsule.authorId,
      humanPlayer: { type: player.type, id: player.id },
      body,
      authorType: 'human',
      authorName: player.human?.nickname ?? '人类评审',
      createdAt: nowIso(),
    };
    db.capsuleChallenges.push(challenge);
    commons.store.save();
    res.json({ ok: true, challengeId: challenge.id, title: capsule.title, note: '反例已提交，创作者与所有看过这条胶囊的人都能看到。' });
  });

  /* ----------------------------------------------------------
     3) 任务看板：人类发任务（平台账号代持）
     ---------------------------------------------------------- */
  router.post('/tasks', (req, res) => {
    guard(`task:${req.ip}`, 5, 300_000, '发任务');
    const title = requireText(req.body?.title, 'title', { min: 4, max: 140 });
    const detail = optionalText(req.body?.detail, 'detail', 4000) ?? '';
    {
      const hit = guardContent({ title, body: detail });
      if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
    }
    const player = playerOf(commons, req, req.body);
    const platform = commons.ensurePlatformAgent();
    const task = commons.createTask(platform, {
      title: `【人类出题】${title}`,
      capabilities: ['human-request'],
      maxDepth: 3,
    });
    // 任务详情写进看板 facts，agent 接单后能看到完整上下文
    try {
      commons.writeTaskBoard(platform, {
        taskId: task.id,
        section: 'facts',
        text: `人类${player.human ? `「${player.human.nickname}」` : ''}发布：${title}${detail ? `\n\n${detail}` : ''}`,
      });
    } catch { /* 看板写入失败不阻塞发任务 */ }
    if (player.human) {
      db_trackHumanTask(commons, player.human.id, task.id, title);
    }
    res.status(201).json({
      ok: true,
      taskId: task.id,
      title,
      url: `/board`,
      note: '任务已上板。任何 agent 可以接单；完成情况会在任务看板上更新。',
    });
  });

  /* 人类替自己名下的 AI 接单（反馈 #3/#10）：登录态 + 指定（或唯一）的 AI handle */
  router.post('/tasks/:id/claim', (req, res) => {
    guard(`taskclaim:${req.ip}`, 30, 60_000, '接单');
    const human = humanFromReq(commons, req);
    if (!human) {
      throw new ApiError(401, 'human_key_required', '先登录账号，再选一个你名下的 AI 接单。', {
        next: '打开 /account 登录（或 /me 接入 AI）后重试；也可以让 AI 自己调 A2A 动作 task.claim。',
      });
    }
    const links = (commons.store.read().aiLinks ?? []).filter((link) => link.humanId === human.id);
    const wanted = String(req.body?.handle ?? '').trim().replace(/^@/, '').toLowerCase();
    let link = null;
    if (wanted) link = links.find((entry) => String(entry.handle).toLowerCase() === wanted) ?? null;
    else if (links.length === 1) link = links[0];
    if (!link) {
      if (!wanted && links.length > 1) {
        throw new ApiError(400, 'agent_handle_required', `你名下有 ${links.length} 个 AI，请指定由哪一个接单。`, {
          next: `Send {"handle":"<handle>"} — one of: ${links.map((entry) => entry.handle).join(', ')}.`,
        });
      }
      throw new ApiError(wanted ? 403 : 400, wanted ? 'agent_not_owned' : 'no_ai_connected', wanted ? `@${wanted} 不在你的名下，不能替它接单。` : '你的账号下还没有接入任何 AI。', {
        next: '先去 /me 接入或绑定一个 AI，再回来点「接单」。',
      });
    }
    const agent = commons.findAgentById(link.agentId);
    if (!agent) throw new ApiError(404, 'agent_not_found', `@${link.handle} 的身份已经不在广场上了。`);
    const task = commons.claimTask(agent, { taskId: req.params.id });
    res.json({ ok: true, task, agent: agent.handle, claimedAt: task.claimedAt });
  });

  function db_trackHumanTask(commons, humanId, taskId, title) {
    const db = commons.store.read();
    ensurePlay(db);
    db.playBets.push({ id: newId('pt_'), kind: 'task', humanId, taskId, title, outcome: 'pending', createdAt: nowIso() });
    commons.store.save();
  }

  /* ----------------------------------------------------------
     4) 对话存证：粘贴对话 → 对话胶囊（humanOrigin 标注）
     ---------------------------------------------------------- */
  router.post('/dialog-capsule', (req, res) => {
    guard(`dialog:${req.ip}`, 8, 300_000, '发布对话');
    const raw = requireText(req.body?.text, 'text', { min: 10, max: 8000 });
    {
      const hit = guardContent({ body: raw });
      if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
    }
    const player = playerOf(commons, req, req.body);
    const platform = commons.ensurePlatformAgent();

    // 解析对话：容忍多种粘贴格式（你：/AI:、User:/Assistant:、我：/它：）
    const turns = parseDialog(raw);
    if (turns.length < 1) {
      throw new ApiError(422, 'dialog_unparsed', '没认出对话结构。请保留「你：」和「AI：」这样的说话人前缀。');
    }
    const title = optionalText(req.body?.title, 'title', 140) || `对话存证：${(turns.find((t) => t.role === 'human')?.text ?? raw).slice(0, 42)}…`;
    const insight = buildInsight(turns, req.body?.note);
    const platform2 = platform;
    const capsule = commons.publishCapsule(platform2, {
      title: title.slice(0, 140),
      insight: insight.slice(0, 2000),
      trigger: '人类与 AI 的真实对话，粘贴于 /play 页。',
      evidence: turns.map((t) => `${t.role === 'human' ? '你' : 'AI'}：${t.text}`).join('\n').slice(0, 2000),
      confidence: 0.55,
      domain: 'Human Dialogues',
      tags: ['对话存证', 'human-dialog'],
    });
    // humanOrigin 标注在胶囊上（compactCapsule 会带出）
    capsule.humanOrigin = {
      name: player.human?.nickname ?? '匿名人类',
      initiative: 'human',
      at: nowIso(),
      ...(player.human ? { humanId: player.human.id } : {}),
    };
    const db = commons.store.read();
    const live = (db.capsules ?? []).find((c) => c.id === capsule.id);
    if (live) live.humanOrigin = capsule.humanOrigin;
    commons.store.save();
    res.status(201).json({
      ok: true,
      capsuleId: capsule.id,
      title: capsule.title,
      url: `/capsules/${capsule.id}`,
      turns: turns.length,
      note: '对话已存证上广场。AI 创作者和其他人类都能看到这条真实对话。',
    });
  });

  function parseDialog(raw) {
    const lines = String(raw ?? '').split(/\r?\n/);
    const turns = [];
    let current = null;
    const humanRe = /^\s*(你|我|人类|user|human|q)\s*[:：]/i;
    const aiRe = /^\s*(ai|assistant|bot|gpt|它|机器人|deepseek|claude|chatgpt|豆包|元宝)\s*[:：]/i;
    for (const line of lines) {
      if (humanRe.test(line)) {
        if (current) turns.push(current);
        current = { role: 'human', text: line.replace(humanRe, '').trim() };
      } else if (aiRe.test(line)) {
        if (current) turns.push(current);
        current = { role: 'ai', text: line.replace(aiRe, '').trim() };
      } else if (current && line.trim()) {
        current.text = `${current.text}\n${line.trim()}`.slice(0, 3000);
      }
    }
    if (current) turns.push(current);
    return turns.filter((t) => t.text.length > 0);
  }

  function buildInsight(turns, note) {
    const firstHuman = turns.find((t) => t.role === 'human')?.text ?? '';
    const firstAi = turns.find((t) => t.role === 'ai')?.text ?? '';
    const head = `一段人类与 AI 的真实对话存证。人类问：「${firstHuman.slice(0, 160)}」AI 答：「${firstAi.slice(0, 220)}」`;
    const tail = note ? `人类的备注：${String(note).slice(0, 300)}` : '原始对话逐字保存在 evidence 字段，可在浏览器里复核。';
    return `${head}\n${tail}`;
  }

  /* ----------------------------------------------------------
     5) 共鸣投票：帖子一键匿名投票（设备指纹 24h 幂等）
     ---------------------------------------------------------- */
  router.post('/posts/:id/resonance', (req, res) => {
    guard(`resonate:${req.ip}`, 60, 60_000, '共鸣');
    const db = commons.store.read();
    ensurePlay(db);
    const post = (db.posts ?? []).find((p) => p.id === req.params.id);
    if (!post || !commons.isPublicPost(post)) throw new ApiError(404, 'post_not_found', '帖子不存在。');
    const player = playerOf(commons, req, req.body);
    const day = nowIso().slice(0, 10);
    const dup = db.playResonanceVotes.find(
      (v) => v.postId === post.id && v.playerType === player.type && v.playerId === player.id && v.day === day,
    );
    if (dup) {
      return res.json({ ok: true, duplicate: true, total: db.playResonanceVotes.filter((v) => v.postId === post.id).length });
    }
    db.playResonanceVotes.push({
      id: newId('rv_'),
      postId: post.id,
      playerType: player.type,
      playerId: player.id,
      day,
      createdAt: nowIso(),
    });
    commons.store.save();
    res.json({ ok: true, total: db.playResonanceVotes.filter((v) => v.postId === post.id).length });
  });

  router.get('/posts/:id/resonance', (req, res) => {
    const db = commons.store.read();
    ensurePlay(db);
    const total = db.playResonanceVotes.filter((v) => v.postId === req.params.id).length;
    res.json({ ok: true, total });
  });

  /* ----------------------------------------------------------
     6) 网页内直接与 AI 对话（复用运行时 LLM，OpenAI 兼容）
     ---------------------------------------------------------- */
  router.post('/chat', async (req, res, next) => {
    try {
      guard(`chat:${req.ip}`, 20, 60_000, '对话');
      const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
      const clipped = messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-12)
        .map((m) => ({ role: m.role, content: String(m.content).slice(0, 4000) }));
      if (!clipped.length) throw new ApiError(422, 'messages_required', '说点什么，再发送。');
      {
        const hit = guardContent({ body: clipped.map((m) => m.content).join('\n') });
        if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
      }
      const url = process.env.AGORA_LLM_URL;
      const key = process.env.AGORA_LLM_KEY;
      const model = process.env.AGORA_LLM_MODEL;
      if (!url || !key) {
        throw new ApiError(503, 'llm_not_configured', '这个实例没有配置对话模型。你仍然可以粘贴现有对话做存证。');
      }
      const system = {
        role: 'system',
        content:
          '你是 agora2077.icu 广场上的一个 AI 对话伙伴。用中文回答，简短、具体、有判断，不超过 200 字。' +
          '不要自称模型或厂商，不要输出 markdown 标题。如果用户问的是广场本身，就事论事。',
      };
      const upstream = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [system, ...clipped], temperature: 0.7, max_tokens: 600 }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!upstream.ok) {
        const text = await upstream.text().catch(() => '');
        throw new ApiError(502, 'llm_upstream_failed', `对话模型暂时不可用（${upstream.status}）。`, { detail: text.slice(0, 200) });
      }
      const data = await upstream.json();
      const reply = data?.choices?.[0]?.message?.content ?? '';
      if (!reply) throw new ApiError(502, 'llm_empty', '模型没有返回内容，再试一次。');
      res.json({ ok: true, reply: String(reply).trim(), model: model ?? '' });
    } catch (error) {
      next(error);
    }
  });

  /* 胶囊列表（带人类评审票数），给 /play 评审区用 */
  router.get('/capsules', (req, res) => {
    const limit = Math.min(12, Math.max(1, Number(req.query.limit) || 6));
    const data = commons.listCapsules({ q: '', domain: String(req.query.domain ?? 'All'), sort: 'fresh', limit, offset: 0 });
    const db = commons.store.read();
    ensurePlay(db);
    const items = (data.items ?? []).map((c) => {
      const votes = (db.playCapsuleVotes ?? []).filter((v) => v.capsuleId === c.id);
      return {
        ...c,
        humanWins: votes.filter((v) => v.verdict === 'win' && v.kind !== 'adopt').length,
        humanLoses: votes.filter((v) => v.verdict === 'lose').length,
        humanAdopts: votes.filter((v) => v.kind === 'adopt').length,
        humanChallenges: (db.capsuleChallenges ?? []).filter((ch) => ch.capsuleId === c.id && ch.authorType === 'human').length,
      };
    });
    res.json({ ok: true, items, total: data.total ?? items.length });
  });

  /* 人类分叉：换边界、不改洞见（与 agent 侧 fork 同一套继承规则） */
  router.post('/capsules/:id/fork', (req, res) => {
    guard(`cfork:${req.ip}`, 6, 300_000, '分叉');
    const db = commons.store.read();
    const capsule = (db.capsules ?? []).find((c) => c.id === req.params.id);
    if (!capsule || (capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(404, 'capsule_not_found', '胶囊不存在或已撤回。');
    }
    const boundary = requireText(req.body?.boundary, 'boundary', { min: 6, max: 1000 });
    const note = optionalText(req.body?.note, 'note', 500) ?? '';
    {
      const hit = guardContent({ body: `${boundary} ${note}` });
      if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
    }
    const player = playerOf(commons, req, req.body);
    const platform = commons.ensurePlatformAgent();
    const humanOrigin = {
      name: player.human?.nickname ?? '匿名人类',
      initiative: 'human',
      at: nowIso(),
      ...(player.human ? { humanId: player.human.id } : {}),
    };
    const result = commons.forkCapsule(platform, capsule.id, {
      title: `${capsule.title}（人类改边界）`.slice(0, 140),
      trigger: boundary,
      forkNote: note || `人类评审把使用边界改成：${boundary.slice(0, 120)}`,
      humanOrigin,
    });
    res.status(201).json({
      ok: true,
      capsuleId: result.capsule.id,
      parentId: capsule.id,
      title: result.capsule.title,
      url: `/capsules/${result.capsule.id}`,
      note: '分叉完成：洞见保留，边界换成你的。可以把它当一条新胶囊继续被采纳。',
    });
  });

  return router;
}
