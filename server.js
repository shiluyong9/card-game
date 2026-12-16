'use strict';
/*
* 纸牌游戏服务端（大哥定的规则，见../RULES.md）
* 零依赖 Node。启动：node server.js（PORT 环境变量，默认 3000）
* 通信：动作 POST /api/...，状态推送 SSE GET /api/events?room=&token=
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DIR = __dirname;
const MAX_PLAYERS = 8;
const TARGET_SCORE = 200;
const BONUS_CARDS = 7;
const BONUS_POINTS = 15;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ---------- 工具 ----------
function shuffle(a) {
const arr = a.slice();
for (let i = arr.length - 1; i > 0; i--) {
const j = crypto.randomInt(i + 1);
[arr[i], arr[j]] = [arr[j], arr[i]];
}
return arr;
}
const newId = () => crypto.randomBytes(8).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('hex');
function cleanName(name) {
if (typeof name!== 'string') return null;
const n = name.trim();
if (!n || [...n].length > 12) return null;
return n;
}

// ---------- 牌堆 ----------
// 数字牌 0-12：0、1 各 1 张，2-12 数字是几就有几张（共 79）
// 冻结x2 护盾x2 连抽3张x2，x2/+1/+4/+6/+8 各 x1（共 90）
function buildDeck() {
const deck = [];
deck.push({ kind: 'num', value: 0});
for (let v = 1; v <= 12; v++) for (let i = 0; i < v; i++) deck.push({ kind: 'num', value: v});
for (let i = 0; i < 3; i++) deck.push({ kind: 'freeze'});
for (let i = 0; i < 3; i++) deck.push({ kind: 'shield'});
for (let i = 0; i < 3; i++) deck.push({ kind: 'draw3'});
deck.push({ kind: 'double'});
for (const v of [1, 4, 6, 8]) deck.push({ kind: 'plus', value: v});
return shuffle(deck);
}
function cardName(c) {
if (c.kind === 'num') return String(c.value);
if (c.kind === 'plus') return '+' + c.value;
return { freeze: '冻结', shield: '护盾', draw3: '连抽3张', double: '×2'}[c.kind];
}

// ---------- 房间 ----------
const rooms = new Map();
function newRoom() {
let code;
do {
code = Array.from({ length: 5}, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
} while (rooms.has(code));
const room = {
code, players: [], phase: 'lobby', // lobby | playing | roundEnd | gameEnd
deck: [], discard: [], roundNo: 0, starterIdx: 0, turnIdx: 0,
pending: null, // {kind:'freeze'|'draw3', by:playerIdx, queue:[kind...]}
    firstExitIdx: null, // 本轮最先退出的玩家，下一轮由他先抽
    seqStack: [], // 连抽3张进行中的序列 [{target, remaining}]，一张一张抽
log: [], winners: [], version: 0, lastActive: Date.now(), chat: [], chatSeq: 0, logTotal: 0, lockUntil: 0,
};
rooms.set(code, room);
return room;
}
function addPlayer(room, name, isBot) {
let n = name, k = 2;
while (room.players.some(p => p.name === n)) n = name + (k++);
const p = {
id: newId(), token: newToken(), name: n, isBot:!!isBot,
total: 0, status: 'active', cards: [], lastGain: null, online: false,
};
room.players.push(p);
return p;
}
function log(room, msg) { room.log.push(msg); room.logTotal++; if (room.log.length > 80) room.log.splice(0, room.log.length - 80); }

// ---------- 计分 ----------
function numCards(p) { return p.cards.filter(c => c.kind === 'num');}
function calcScore(p) {
const numSum = numCards(p).reduce((s, c) => s + c.value, 0);
const plusSum = p.cards.filter(c => c.kind === 'plus').reduce((s, c) => s + c.value, 0);
const hasDouble = p.cards.some(c => c.kind === 'double');
return numSum * (hasDouble? 2: 1) + plusSum;
}
function bank(room, p, status, bonus) {
if (room.firstExitIdx === null) room.firstExitIdx = room.players.indexOf(p);
const gain = calcScore(p) + (bonus || 0);
p.total += gain;
p.lastGain = gain;
p.status = status;
return gain;
}

// ---------- 抽牌核心 ----------
function drawFromDeck(room) {
if (room.deck.length === 0) {
if (room.discard.length === 0) return null;
room.deck = shuffle(room.discard);
room.discard = [];
log(room, '牌堆抽完了，重新洗牌（' + room.deck.length + ' 张）');
}
return room.deck.pop();
}
// 给玩家抽一张并结算。返回 'ok' | 'bust' | 'bonus' | 'action' | 'empty'
// action 时 card 是冻结/连抽3张，由调用方处理选目标
function drawOne(room, idx) {
  room.lockUntil = Date.now() + 1200;
const p = room.players[idx];
const card = drawFromDeck(room);
if (!card) { log(room, '没牌可抽了'); return { result: 'empty', card: null};}
if (card.kind === 'num') {
const dup = numCards(p).some(c => c.value === card.value);
if (dup) {
const si = p.cards.findIndex(c => c.kind === 'shield');
if (si >= 0) {
room.discard.push(p.cards.splice(si, 1)[0], card);
log(room, p.name + ' 抽到重复的 ' + card.value + '，护盾挡下，没爆炸');
return { result: 'ok', card};
}
p.cards.push(card);
if (room.firstExitIdx === null) room.firstExitIdx = idx;
p.status = 'bust';
p.lastGain = 0;
log(room, '💥 ' + p.name + ' 抽到重复的 ' + card.value + '，爆炸！本轮 0 分');
return { result: 'bust', card};
}
p.cards.push(card);
log(room, p.name + ' 抽到 ' + card.value + '（本轮 ' + calcScore(p) + ' 分）');
if (numCards(p).length >= BONUS_CARDS) {
const gain = bank(room, p, 'bonus', BONUS_POINTS);
log(room, '🎉 ' + p.name + ' 凑满 7 张数字牌，奖励 ' + BONUS_POINTS + ' 分，本轮共 ' + gain + ' 分，停手记分');
return { result: 'bonus', card};
}
return { result: 'ok', card};
}
if (card.kind === 'freeze' || card.kind === 'draw3') {
log(room, p.name + ' 抽到【' + cardName(card) + '】');
return { result: 'action', card};
}
// plus / double / shield 直接放面前
p.cards.push(card);
log(room, p.name + ' 抽到【' + cardName(card) + '】（本轮 ' + calcScore(p) + ' 分）');
return { result: 'ok', card};
}

function activeIdxs(room) {
return room.players.map((p, i) => i).filter(i => room.players[i].status === 'active');
}
// 从 fromIdx 之后找下一个还能抽的玩家，找不到返回 -1
function nextActive(room, fromIdx) {
const n = room.players.length;
for (let k = 1; k <= n; k++) {
const i = (fromIdx + k) % n;
if (room.players[i].status === 'active') return i;
}
return -1;
}

function endRound(room) {
for (const p of room.players) {
room.discard.push(...p.cards);
p.cards = [];
}
const reached = room.players.filter(p => p.total >= TARGET_SCORE);
if (reached.length) {
const best = Math.max(...reached.map(p => p.total));
room.winners = room.players.filter(p => p.total === best).map(p => p.id);
room.phase = 'gameEnd';
log(room, '🏆 游戏结束！' + room.players.filter(p => room.winners.includes(p.id)).map(p => p.name).join('、') + ' 以 ' + best + ' 分获胜');
} else {
room.phase = 'roundEnd';
log(room, '—— 第 ' + room.roundNo + ' 轮结束 ——');
}
}

function startRound(room, first) {
room.roundNo++;
for (const p of room.players) { p.status = 'active'; p.cards = []; p.lastGain = null;}
room.pending = null;
room.seqStack = [];
if (first) {
room.starterIdx = crypto.randomInt(room.players.length);
room.deck = buildDeck();
room.discard = [];
} else {
room.starterIdx = room.firstExitIdx !== null ? room.firstExitIdx : (room.starterIdx + 1) % room.players.length;
}
room.firstExitIdx = null;
room.turnIdx = room.starterIdx;
room.phase = 'playing';
log(room, '—— 第 ' + room.roundNo + ' 轮开始，' + room.players[room.starterIdx].name + ' 先抽（牌堆剩 ' + room.deck.length + ' 张）——');
}

// 每次动作后调用：推进回合 / 结束本轮 / 触发机器人
function afterAction(room) {
  room.version++;
  room.lastActive = Date.now();
  if (room.phase === 'playing' && !room.pending && room.seqStack.length === 0) {
    if (activeIdxs(room).length === 0) endRound(room);
  }
  broadcast(room);
  scheduleBot(room);
}
function advanceTurn(room) {
  const nxt = nextActive(room, room.turnIdx);
  if (nxt >= 0) room.turnIdx = nxt;
}
// 连抽3张：一张一张抽（间隔让所有人看清），爆炸/奖励立刻结束该序列，
// 抽到功能牌当场使用（先选目标生效，再继续抽剩下的）——2026-12-15 大哥定
function processSeq(room) {
  if (room.phase !== 'playing') return;
  while (room.seqStack.length) {
    const seq = room.seqStack[room.seqStack.length - 1];
    const target = room.players[seq.target];
    if (target.status !== 'active' || seq.remaining <= 0) { room.seqStack.pop(); continue; }
    break;
  }
  if (!room.seqStack.length) {
    advanceTurn(room);
    afterAction(room);
    return;
  }
  const seq = room.seqStack[room.seqStack.length - 1];
  const r = drawOne(room, seq.target);
  seq.remaining--;
  if (r.result === 'action') {
    // 功能牌当场使用：由抽到它的人立刻选目标
    room.pending = { kind: r.card.kind, by: seq.target, queue: [], fromSeq: true };
    afterAction(room);
    return;
  }
  if (r.result === 'bust' || r.result === 'bonus' || r.result === 'empty') {
    room.seqStack.pop(); // 爆炸/奖励，剩下的不抽了
  }
  afterAction(room);
  if (room.phase === 'playing' && !room.pending && room.seqStack.length) {
    setTimeout(() => processSeq(room), 1200);
  } else if (room.phase === 'playing' && !room.pending && !room.seqStack.length) {
    advanceTurn(room); // 爆炸/奖励结束序列，推进到下一位
    afterAction(room);
  }
}
function continueSeq(room) {
  afterAction(room);
  if (room.phase === 'playing' && !room.pending) {
    if (room.seqStack.length) setTimeout(() => processSeq(room), 900);
    else { advanceTurn(room); afterAction(room); }
  }
}

// ---------- 动作 ----------
function doDraw(room, idx) {
  const r = drawOne(room, idx);
  if (r.result === 'action') {
    room.pending = { kind: r.card.kind, by: idx, queue: [] };
  } else {
    advanceTurn(room);
  }
  afterAction(room);
}
function doStop(room, idx) {
  const p = room.players[idx];
  const gain = bank(room, p, 'stopped');
  log(room, p.name + ' 停手，本轮 ' + gain + ' 分记入计分板（总分 ' + p.total + '）');
  advanceTurn(room);
  afterAction(room);
}
function doTarget(room, idx, targetIdx) {
  const pend = room.pending;
  const chooser = room.players[idx];
  const target = room.players[targetIdx];
  room.pending = null;
  room.discard.push({ kind: pend.kind });

  if (pend.kind === 'freeze') {
    const gain = bank(room, target, 'frozen');
    log(room, '❄️ ' + chooser.name + ' 冻结了 ' + target.name + '，' + target.name + ' 带 ' + gain + ' 分离场（总分 ' + target.total + '）');
  } else { // draw3：开启连抽序列，一张一张抽
    log(room, '🃏 ' + chooser.name + ' 指定 ' + target.name + ' 连抽 3 张（一张一张抽）');
    room.seqStack.push({ target: targetIdx, remaining: 3 });
    afterAction(room);
    setTimeout(() => processSeq(room), 900);
    return;
  }
  // 冻结结算完：若在连抽序列中，继续抽剩下的；否则推进回合
  if (pend.fromSeq || room.seqStack.length) continueSeq(room);
  else { advanceTurn(room); afterAction(room); }
}

// ---------- 机器人 ----------
function scheduleBot(room) {
if (room.phase!== 'playing') return;
if (room.seqStack.length && !room.pending) return;
let idx = -1;
if (room.pending) idx = room.pending.by;
else idx = room.turnIdx;
const p = room.players[idx];
if (!p ||!p.isBot) return;
const ver = room.version;
setTimeout(() => {
if (room.phase!== 'playing') return;
if (room.version!== ver) { scheduleBot(room); return; } // 状态变了就重新排队，别死机
try { botAct(room, idx);} catch (e) { console.error('bot error', e);}
 }, Math.max(900 + crypto.randomInt(700), room.lockUntil - Date.now() + 250));
}
function botAct(room, idx) {
const p = room.players[idx];
if (room.pending && room.pending.by === idx) {
const actives = activeIdxs(room);
if (!actives.length) return;
let target;
if (room.pending.kind === 'freeze') {
// 自己分数高就冻自己保分，否则冻分数最高的对手
const others = actives.filter(i => i!== idx);
const bestOther = others.sort((a, b) => calcScore(room.players[b]) - calcScore(room.players[a]))[0];
target = (calcScore(p) >= 28 || bestOther === undefined)? idx: bestOther;
} else {
const others = actives.filter(i => i!== idx);
target = others.length
? others.sort((a, b) => calcScore(room.players[b]) - calcScore(room.players[a]))[0]
: idx;
}
doTarget(room, idx, target);
return;
}
if (room.seqStack.length || room.turnIdx!== idx || p.status!== 'active') return;
const score = calcScore(p);
const nums = numCards(p).length;
// 简单策略：分数越高越保守；接近 7 张奖励时更敢抽
let stopAt = 26;
if (nums >= 5) stopAt = 34;
if (nums === 6) stopAt = 44;
if (p.cards.some(c => c.kind === 'shield')) stopAt += 8;
if (score >= stopAt || (score >= 18 && crypto.randomInt(100) < 25)) doStop(room, idx);
else doDraw(room, idx);
}

// ---------- 状态下发 ----------
function viewFor(room, me) {
return {
code: room.code, phase: room.phase, roundNo: room.roundNo,
deckLeft: room.deck.length, discardLeft: room.discard.length,
turnId: room.phase === 'playing'? room.players[room.turnIdx]?.id: null,
pending: room.pending? { kind: room.pending.kind, byId: room.players[room.pending.by].id}: null,
seq: room.seqStack.length ? { targetId: room.players[room.seqStack[room.seqStack.length-1].target].id, remaining: room.seqStack[room.seqStack.length-1].remaining } : null,
winners: room.winners, log: room.log.slice(-40), chat: room.chat.slice(-30), logTotal: room.logTotal, lockMs: Math.max(0, room.lockUntil - Date.now()),
youId: me? me.id: null,
hostId: room.players[0]? room.players[0].id: null,
players: room.players.map(p => ({
id: p.id, name: p.name, isBot: p.isBot, online: p.online,
total: p.total, status: p.status, lastGain: p.lastGain,
score: calcScore(p), cards: p.cards,
})),
};
}
const sseClients = new Map(); // roomCode -> Set<{res, playerId}>
function broadcast(room) {
const set = sseClients.get(room.code);
if (!set) return;
for (const c of set) {
const me = room.players.find(p => p.id === c.playerId);
try { c.res.write('data: ' + JSON.stringify(viewFor(room, me)) + '\n\n');} catch (e) { /* ignore */}
}
}

// ---------- HTTP ----------
function sendJson(res, obj, code) {
const body = JSON.stringify(obj);
res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8'});
res.end(body);
}
function readBody(req) {
return new Promise(resolve => {
let data = '';
req.on('data', ch => { data += ch; if (data.length > 1e6) req.destroy();});
req.on('end', () => { try { resolve(JSON.parse(data || '{}'));} catch (e) { resolve({});}});
});
}
function auth(room, token) {
return room? room.players.find(p => p.token === token): null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.js': 'text/javascript', '.css': 'text/css'};
function serveStatic(req, res, urlPath) {
let file = urlPath === '/'? 'index.html': urlPath.slice(1);
if (!/^(index\.html|cards\/[a-z0-9-]+\.png)$/.test(file)) { res.writeHead(404); res.end('not found'); return;}
const full = path.join(DIR, file);
fs.readFile(full, (err, data) => {
if (err) { res.writeHead(404); res.end('not found'); return;}
res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache'});
res.end(data);
});
}

async function handleApi(req, res, url) {
const action = url.pathname.replace('/api/', '');
if (action === 'events' && req.method === 'GET') {
const room = rooms.get((url.searchParams.get('room') || '').toUpperCase());
const me = auth(room, url.searchParams.get('token'));
if (!room ||!me) { res.writeHead(401); res.end(); return;}
res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
me.online = true;
if (!sseClients.has(room.code)) sseClients.set(room.code, new Set());
const client = { res, playerId: me.id};
sseClients.get(room.code).add(client);
res.write('data: ' + JSON.stringify(viewFor(room, me)) + '\n\n');
const ping = setInterval(() => { try { res.write(': ping\n\n');} catch (e) { /* ignore */}}, 25000);
req.on('close', () => {
clearInterval(ping);
sseClients.get(room.code)?.delete(client);
me.online = [...(sseClients.get(room.code) || [])].some(c => c.playerId === me.id);
broadcast(room);
});
broadcast(room);
return;
}

const body = await readBody(req);

if (action === 'create') {
const name = cleanName(body.name);
if (!name) return sendJson(res, { error: '名字不能为空，最多 12 个字'}, 400);
const room = newRoom();
const me = addPlayer(room, name, false);
log(room, name + ' 创建了房间');
return sendJson(res, { room: room.code, token: me.token, playerId: me.id});
}
if (action === 'join') {
const room = rooms.get(String(body.room || '').toUpperCase().trim());
const name = cleanName(body.name);
if (!room) return sendJson(res, { error: '房间不存在，检查房间号'}, 404);
if (!name) return sendJson(res, { error: '名字不能为空，最多 12 个字'}, 400);
// 断线重连：带 token 且对得上就直接回原座位
const back = auth(room, body.token);
if (back) return sendJson(res, { room: room.code, token: back.token, playerId: back.id});
if (room.phase!== 'lobby') return sendJson(res, { error: '游戏已经开始了'}, 400);
if (room.players.length >= MAX_PLAYERS) return sendJson(res, { error: '房间满了（最多 ' + MAX_PLAYERS + ' 人）'}, 400);
const me = addPlayer(room, name, false);
log(room, name + ' 加入了房间');
broadcast(room);
return sendJson(res, { room: room.code, token: me.token, playerId: me.id});
}

const room = rooms.get(String(body.room || '').toUpperCase().trim());
const me = auth(room, body.token);
if (!room ||!me) return sendJson(res, { error: '房间或身份无效'}, 401);
const myIdx = room.players.indexOf(me);
const isHost = myIdx === 0;
const err = msg => sendJson(res, { error: msg}, 400);

switch (action) {
case 'state':
return sendJson(res, viewFor(room, me));
case 'addBot': {
if (!isHost || room.phase!== 'lobby') return err('只有房主能在大厅加机器人');
if (room.players.length >= MAX_PLAYERS) return err('房间满了');
const botNames = ['机器人小明', '机器人小红', '机器人阿强', '机器人小美', '机器人大壮', '机器人小雪', '机器人老王'];
const bot = addPlayer(room, botNames[room.players.length % botNames.length], true);
bot.online = true;
log(room, bot.name + ' 加入了房间');
broadcast(room);
return sendJson(res, { ok: true});
}
case 'kick': {
if (!isHost || room.phase!== 'lobby') return err('只有房主能在大厅踢人');
const i = room.players.findIndex(p => p.id === body.playerId);
if (i <= 0) return err('不能踢这个人');
log(room, room.players[i].name + ' 被请出了房间');
room.players.splice(i, 1);
broadcast(room);
return sendJson(res, { ok: true});
}
case 'start': {
if (!isHost) return err('只有房主能开始');
if (room.phase!== 'lobby' && room.phase!== 'gameEnd') return err('游戏已经在进行中');
if (room.players.length < 2) return err('至少 2 个人才能开始，可以先加机器人');
for (const p of room.players) p.total = 0;
room.winners = [];
room.roundNo = 0;
room.log = [];
log(room, '游戏开始！先到 ' + TARGET_SCORE + ' 分的人获胜');
startRound(room, true);
afterAction(room);
return sendJson(res, { ok: true});
}
case 'draw': {
if (Date.now() < room.lockUntil) return err('等看清这张牌');
if (room.phase!== 'playing' || room.pending || room.seqStack.length) return err('现在不能抽牌');
if (room.turnIdx!== myIdx || me.status!== 'active') return err('还没轮到你');
doDraw(room, myIdx);
return sendJson(res, { ok: true});
}
case 'stop': {
if (Date.now() < room.lockUntil) return err('等看清这张牌');
if (room.phase!== 'playing' || room.pending || room.seqStack.length) return err('现在不能停手');
if (room.turnIdx!== myIdx || me.status!== 'active') return err('还没轮到你');
doStop(room, myIdx);
return sendJson(res, { ok: true});
}
case 'target': {
if (Date.now() < room.lockUntil) return err('等看清这张牌');
if (room.phase!== 'playing' ||!room.pending) return err('现在不用选目标');
if (room.pending.by!== myIdx) return err('不是你选目标');
const ti = room.players.findIndex(p => p.id === body.playerId);
if (ti < 0 || room.players[ti].status!== 'active') return err('只能选还在本轮的玩家');
doTarget(room, myIdx, ti);
return sendJson(res, { ok: true});
}
case 'chat': {
  const text = String(body.text || '').trim().slice(0, 60);
  if (!text) return err('消息不能为空');
  room.chat.push({ id: ++room.chatSeq, name: me.name, text, ts: Date.now() });
  if (room.chat.length > 60) room.chat.splice(0, room.chat.length - 60);
  room.lastActive = Date.now(); // 聊天不递增 version，否则会打断机器人已排队的行动
  broadcast(room);
  return sendJson(res, { ok: true });
}
case 'nextRound': {
if (room.phase!== 'roundEnd') return err('本轮还没结束');
startRound(room, false);
afterAction(room);
return sendJson(res, { ok: true});
}
default:
return err('未知操作');
}
}

const server = http.createServer((req, res) => {
const url = new URL(req.url, 'http://localhost');
if (url.pathname.startsWith('/api/')) {
handleApi(req, res, url).catch(e => { console.error(e); try { sendJson(res, { error: '服务器出错'}, 500);} catch (_) { /* ignore */}});
} else {
serveStatic(req, res, url.pathname);
}
});
server.listen(PORT, '0.0.0.0', () => console.log('card game server on port ' + PORT));

// 清理 3 小时没活动的房间
setInterval(() => {
const now = Date.now();
for (const [code, room] of rooms) if (now - room.lastActive > 3 * 3600 * 1000) rooms.delete(code);
}, 600000);
