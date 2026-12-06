#!/usr/bin/env node
/**
 * 彩头 · 官方开奖抓取脚本
 *
 * 用 Node 18+ 自带 fetch 从官方公开接口抓取双色球 / 大乐透最近若干期，
 * 校验后写入项目根目录的 latest.json，供 GitHub Pages 同源读取。
 *
 * 可在本机手动运行：
 *   node scripts/fetch-latest.mjs
 *
 * GitHub Actions 会按 .github/workflows/update-latest.yml 的定时任务运行。
 * 本脚本只读取官方公开接口，不写入任何第三方服务，也不会编造数据：
 * 解析失败或校验失败的期号会被丢弃；某个玩法全部失败时保留旧数据并给出提示。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = join(ROOT, 'latest.json');
const MAX_DRAWS = 60;
const TIMEOUT_MS = 15000;

const GAMES = {
  ssq: {
    name: '双色球',
    source: {
      name: '中国福利彩票发行管理中心',
      site: '中国福利彩票网',
      url: 'https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice?name=ssq&issueCount=&issueStart=&issueEnd=&dayStart=&dayEnd=&pageNo=1&pageSize=60&week=&systemType=PC',
      page: 'https://www.cwl.gov.cn/ygkj/wqkjgg/ssq/'
    },
    referer: 'https://www.cwl.gov.cn/',
    primary: { picks: 6, size: 33 },
    secondary: { picks: 1, size: 16 }
  },
  dlt: {
    name: '大乐透',
    source: {
      name: '中国体育彩票',
      site: '中国体彩网',
      url: 'https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry?gameNo=85&provinceId=0&pageSize=60&isVerify=1&pageNo=1',
      page: 'https://www.lottery.gov.cn/historykj/history.jspx?_ltype=dlt'
    },
    referer: 'https://www.lottery.gov.cn/',
    primary: { picks: 5, size: 35 },
    secondary: { picks: 2, size: 12 }
  }
};

function pad2(value) {
  return String(value).padStart(2, '0');
}

function normalizeDate(input) {
  const raw = String(input || '').trim();
  const match = raw.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function parseNumberList(value) {
  return String(value || '')
    .match(/\d+/g)
    ?.map(Number) || [];
}

function validateDraw(raw, game) {
  if (!raw) return null;
  const issue = String(raw.issue || '').trim();
  const date = normalizeDate(raw.date);
  const main = Array.isArray(raw.main) ? raw.main.map(Number) : [];
  const special = Array.isArray(raw.special) ? raw.special.map(Number) : [];
  const total = game.primary.picks + game.secondary.picks;
  if (!/^\d{3,12}$/.test(issue)) return null;
  if (!date) return null;
  if (main.length !== game.primary.picks || special.length !== game.secondary.picks) return null;
  if ([...main, ...special].some((number) => !Number.isInteger(number))) return null;
  if (new Set(main).size !== main.length || new Set(special).size !== special.length) return null;
  if (main.some((number) => number < 1 || number > game.primary.size)) return null;
  if (special.some((number) => number < 1 || number > game.secondary.size)) return null;
  if (main.length + special.length !== total) return null;
  return {
    issue,
    date,
    main: main.slice().sort((a, b) => a - b),
    special: special.slice().sort((a, b) => a - b)
  };
}

async function fetchJson(url, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0 (compatible; CaitouLotteryBot/1.0; +https://github.com/)',
        Referer: referer
      }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSsq() {
  const game = GAMES.ssq;
  const payload = await fetchJson(game.source.url, game.referer);
  if (!payload || payload.state !== 0 || !Array.isArray(payload.result)) {
    throw new Error('官方接口返回结构异常');
  }
  return payload.result.slice(0, MAX_DRAWS).map((item) => validateDraw({
    issue: item.code,
    date: item.date,
    main: parseNumberList(item.red),
    special: parseNumberList(item.blue)
  }, game)).filter(Boolean);
}

async function fetchDlt() {
  const game = GAMES.dlt;
  const payload = await fetchJson(game.source.url, game.referer);
  const list = payload?.value?.list;
  if (!Array.isArray(list)) throw new Error('官方接口返回结构异常');
  return list.slice(0, MAX_DRAWS).map((item) => {
    const numbers = parseNumberList(item.lotteryDrawResult);
    return validateDraw({
      issue: item.lotteryDrawNum,
      date: item.lotteryDrawTime,
      main: numbers.slice(0, game.primary.picks),
      special: numbers.slice(game.primary.picks)
    }, game);
  }).filter(Boolean);
}

function sortDraws(draws) {
  return draws.slice().sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return String(b.issue).localeCompare(String(a.issue), 'zh-CN', { numeric: true });
  });
}

async function readExisting() {
  try {
    const text = await readFile(OUTPUT, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed && parsed.games && typeof parsed.games === 'object') return parsed;
  } catch (error) {
    // Missing or broken file: regenerate from scratch.
  }
  return null;
}

async function main() {
  const existing = await readExisting();
  const nextGames = {};
  let failures = 0;

  for (const [key, game] of Object.entries(GAMES)) {
    if (key === 'ssq') {
      try {
        const draws = sortDraws(await fetchSsq());
        if (!draws.length) throw new Error('未解析到有效开奖');
        nextGames[key] = { source: { ...game.source }, fetchedAt: new Date().toISOString(), draws };
        console.log(`[ssq] ${draws.length} 期，最新 ${draws[0].issue} ${draws[0].date}`);
      } catch (error) {
        failures += 1;
        console.warn(`[ssq] 抓取失败：${error.message}`);
        if (existing?.games?.ssq) {
          nextGames.ssq = existing.games.ssq;
          console.warn('[ssq] 保留 latest.json 中的旧数据');
        }
      }
    } else {
      try {
        const draws = sortDraws(await fetchDlt());
        if (!draws.length) throw new Error('未解析到有效开奖');
        nextGames[key] = { source: { ...game.source }, fetchedAt: new Date().toISOString(), draws };
        console.log(`[dlt] ${draws.length} 期，最新 ${draws[0].issue} ${draws[0].date}`);
      } catch (error) {
        failures += 1;
        console.warn(`[dlt] 抓取失败：${error.message}`);
        if (existing?.games?.dlt) {
          nextGames.dlt = existing.games.dlt;
          console.warn('[dlt] 保留 latest.json 中的旧数据');
        }
      }
    }
  }

  if (!Object.keys(nextGames).length) {
    console.error('两个官方来源都没有可用数据，latest.json 未改动。');
    process.exit(1);
  }

  const unchanged = existing
    && Object.keys(nextGames).length === Object.keys(existing.games || {}).length
    && Object.keys(nextGames).every((key) => (
      JSON.stringify(nextGames[key].draws) === JSON.stringify(existing.games[key]?.draws)
      && JSON.stringify(nextGames[key].source || {}) === JSON.stringify(existing.games[key]?.source || {})
    ));

  if (unchanged) {
    console.log('开奖数据没有变化，latest.json 保持不变。');
    return;
  }

  const output = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    generator: 'scripts/fetch-latest.mjs',
    notice: '数据来自官方公开开奖接口，经格式校验后写入；仅供离线展示与选号参考，开奖结果请以官方公告为准。',
    games: nextGames
  };
  await writeFile(OUTPUT, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  console.log(`latest.json 已写入（${Object.keys(nextGames).join(', ')}）。`);
  if (failures) console.warn(`${failures} 个来源本次抓取失败，已保留旧数据。`);
}

main().catch((error) => {
  console.error(`抓取脚本异常：${error.stack || error.message}`);
  process.exit(1);
});
