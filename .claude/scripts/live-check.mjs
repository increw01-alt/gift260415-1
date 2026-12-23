#!/usr/bin/env node
// 배포 뒤 최신 화면 확인. 이 PC 의 사이트 파일과 공개 주소가 돌려주는 내용을 비교한다. 추가 설치는 필요 없다(Node 22 이상).
// 원칙: 관찰만 한다. 다시 배포하거나 캐시를 비우지 않는다. 읽기 요청만 보내고 스크립트를 실행하지 않아 방문 통계에 잡히지 않는다.
//
//   node .claude/scripts/live-check.mjs                     project.yaml 의 brand.domain 과 비교
//   node .claude/scripts/live-check.mjs --wait 5            배포가 끝날 때까지 최대 5분 동안 다시 확인
//   node .claude/scripts/live-check.mjs --url https://이름.pages.dev   다른 주소(프리뷰 배포)와 비교
//   옵션: --every 15(다시 확인하는 간격, 초)  --max-pages 50  --strict(오류가 있으면 종료 코드 1)  --json
//
// 비교하는 것: HTML 과 그 HTML 이 부르는 사이트 안의 CSS·JS. 이미지·API·_headers·404.html 은 비교하지 않는다.
// 종료 코드: 0 확인함, 1 --strict 인데 오류 있음, 2 확인 못 함(주소가 없거나 접속 실패. 통과가 아니다)
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { CannotCheck, ROOT, config, findPages, siteRoot, slash } from "./site-files.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const a = { url: "", wait: 0, every: 15, maxPages: 50, strict: false, json: false };
  const value = { "--url": "url", "--wait": "wait", "--every": "every", "--max-pages": "maxPages" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (value[k]) { const v = argv[++i]; a[value[k]] = typeof a[value[k]] === "number" ? Number(v) : v; }
    else if (k === "--strict") a.strict = true;
    else if (k === "--json") a.json = true;
    else throw new CannotCheck(`모르는 옵션: ${k}`);
  }
  if (!(a.wait >= 0) || !(a.every >= 1) || !(a.maxPages >= 1)) throw new CannotCheck("--wait, --every, --max-pages 는 숫자로 적는다");
  return a;
}

/** Cloudflare 이메일 보호: 첫 바이트가 열쇠인 XOR */
function unhide(hex) {
  const b = Buffer.from(hex, "hex");
  return b.subarray(1).map((x) => x ^ b[0]).toString("utf8");
}

/** 줄바꿈과 Cloudflare 가 내보낼 때 바꾸는 것을 걷어 낸다. 남은 차이는 실제 내용 차이다. */
function clean(text) {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
    .replace(/<!--\/?email_off-->/g, "")
    .replace(/<script[^>]*(?:\/cdn-cgi\/scripts\/[^>]*email-decode|static\.cloudflareinsights\.com\/beacon)[^>]*><\/script>/g, "")
    .replace(/<script>\(function\(\)\{function c\(\)[^<]*\/cdn-cgi\/challenge-platform\/[^<]*<\/script>/g, "")
    .replace(/<(span|a)[^>]*class="__cf_email__"[^>]*data-cfemail="([0-9a-f]+)"[^>]*>.*?<\/\1>/g, (_, tag, hex) => unhide(hex))
    .replace(/\/cdn-cgi\/l\/email-protection#([0-9a-f]+)/g, (_, hex) => `mailto:${unhide(hex)}`)
    .trim();
}

function firstDiff(mine, theirs) {
  const a = mine.split("\n"), b = theirs.split("\n");
  let i = 0;
  while (a[i] === b[i]) i++;
  // 한 줄짜리 압축 파일도 있으므로 달라지는 자리 근처만 보여 준다
  const x = a[i] ?? "", y = b[i] ?? "";
  let c = 0;
  while (c < x.length && x[c] === y[c]) c++;
  const cut = (s) => s.slice(Math.max(0, c - 20), c + 40).trim() || "(없음)";
  return `${i + 1}번째 줄 — 이 PC: ${cut(x)} / 공개: ${cut(y)}`;
}

/** 비교할 목록: 페이지와 그 페이지가 부르는 사이트 안의 CSS·JS. 주소의 ?v= 까지 방문자와 똑같이 요청한다. */
function targets(dir, base, maxPages) {
  const files = findPages(dir).filter((f) => relative(dir, f) !== "404.html");
  const list = new Map();
  for (const f of files.slice(0, maxPages)) {
    const path = slash(relative(dir, f)).split("/").map(encodeURIComponent).join("/").replace(/(^|\/)index\.html$/, "$1");
    const url = new URL(path, base);
    const html = readFileSync(f, "utf8");
    list.set(url.href, { url: url.href, text: html });
    for (const m of html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)=["']([^"']+)["']/gi)) {
      let asset;
      try { asset = new URL(m[1].replaceAll("&amp;", "&"), url); } catch { continue; }
      if (asset.origin !== base.origin || !/\.(css|m?js)$/i.test(asset.pathname) || list.has(asset.href)) continue;
      const local = resolve(join(dir, decodeURIComponent(asset.pathname)));
      if (!local.startsWith(dir + sep)) continue;
      list.set(asset.href, { url: asset.href, text: existsSync(local) ? readFileSync(local, "utf8") : null, asset: true });
    }
  }
  return { list: [...list.values()], skipped: Math.max(0, files.length - maxPages) };
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { "User-Agent": "Mozilla/5.0 (compatible; live-check)" } });
  return { status: res.status, headers: res.headers, final: new URL(res.url), text: await res.text() };
}

/** 한 주소의 상태: ok | nolocal | stale | cached | missing | moved | blocked | unreachable */
async function look(t) {
  if (t.text === null) return { ...t, state: "nolocal" };
  let r;
  try { r = await get(t.url); } catch (e) { return { ...t, state: "unreachable", why: e.cause?.code || e.message }; }
  if ([401, 403, 429].includes(r.status) || r.status >= 500) return { ...t, state: "blocked", why: `응답 코드 ${r.status}` };
  if (r.status >= 400) return { ...t, state: "missing", why: `응답 코드 ${r.status}` };
  if (r.final.origin !== new URL(t.url).origin) return { ...t, state: "moved", why: r.final.origin };
  const mine = clean(t.text), theirs = clean(r.text);
  const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1] || 0);
  if (mine === theirs) return { ...t, state: "ok", maxAge };
  const fresh = new URL(t.url);
  fresh.searchParams.set("live-check", String(Date.now()));
  try {
    const f = await get(fresh.href);
    if (f.status < 400 && clean(f.text) === mine) return { ...t, state: "cached", why: `cf-cache-status ${r.headers.get("cf-cache-status") || "없음"}, age ${r.headers.get("age") || "없음"}` };
  } catch { /* 아래에서 반영되지 않음으로 알린다 */ }
  return { ...t, state: "stale", why: firstDiff(mine, theirs) };
}

async function lookAll(list) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => { while (next < list.length) { const i = next++; out[i] = await look(list[i]); } }));
  return out;
}

/** 비교 기준인 이 PC 가 GitHub 의 배포 브랜치와 같은지. 다르면 "반영되지 않음"의 원인이 이 PC 일 수 있다. */
function localNotes(dir) {
  const git = (...a) => { const r = spawnSync("git", a, { cwd: ROOT, encoding: "utf8", timeout: 15000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }); return r.status === 0 ? r.stdout.trim() : null; };
  if (git("rev-parse", "--show-toplevel") === null) return [];
  const notes = [];
  if (git("status", "--porcelain", "--", dir)) notes.push("사이트 폴더에 커밋하지 않은 변경이 있다. 이 변경은 배포되지 않았다");
  const branch = config("deploy.production_branch") || "main";
  const head = git("rev-parse", "HEAD"), remote = git("ls-remote", "origin", `refs/heads/${branch}`)?.split(/\s/)[0];
  if (!remote) notes.push(`GitHub 의 ${branch} 브랜치를 확인하지 못했다. 이 PC 의 파일이 최신인지 직접 확인한다`);
  else if (head !== remote) notes.push(`이 PC 의 커밋(${head?.slice(0, 7)})과 GitHub ${branch}(${remote.slice(0, 7)})이 다르다. push 하지 않았거나 받지 않은 변경이 있다`);
  return notes;
}

const SAY = {
  stale: ["오류", (r) => `배포가 반영되지 않았거나 내용이 다름: ${r.why}`],
  cached: ["오류", (r) => `캐시 때문에 옛 화면이 보임(새로 요청하면 최신, ${r.why})`],
  missing: ["오류", (r) => `공개 주소에 없음(${r.why})`],
  nolocal: ["경고", () => "확인 못 함: 이 PC 에 파일이 없다. 먼저 빌드한다"],
  moved: ["경고", (r) => `다른 주소로 넘어가 확인 못 함: ${r.why}`],
  blocked: ["경고", (r) => `확인 못 함(${r.why}. 자동 접속을 막았거나 서버 오류)`],
  unreachable: ["경고", (r) => `확인 못 함(접속 실패: ${r.why})`],
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const address = args.url || config("brand.domain");
  if (!address) throw new CannotCheck("비교할 주소가 없다. project.yaml 의 brand.domain 을 채우거나 --url 로 알려 준다");
  let base;
  try { base = new URL("/", /^https?:\/\//i.test(address) ? address : `https://${address}`); } catch { throw new CannotCheck(`주소가 올바르지 않다: ${address}`); }
  const dir = siteRoot();
  const { list, skipped } = targets(dir, base, args.maxPages);
  if (!list.length) throw new CannotCheck("비교할 HTML 이 없다");

  const until = Date.now() + args.wait * 60000;
  const behind = (r) => ["stale", "cached", "missing"].includes(r.state);
  let results = await lookAll(list);
  while (results.some(behind) && Date.now() + args.every * 1000 <= until) {
    if (!args.json) console.log(`아직 ${results.filter(behind).length}개가 최신이 아니다. ${args.every}초 뒤 다시 확인한다`);
    await sleep(args.every * 1000);
    const again = await lookAll(results.filter(behind));
    results = results.map((r) => again.find((a) => a.url === r.url) || r);
  }
  const unchecked = results.filter((r) => ["nolocal", "moved", "blocked", "unreachable"].includes(r.state));
  if (unchecked.length === results.length) throw new CannotCheck(`${base.href} 의 어느 쪽도 읽지 못했다(${unchecked.find((r) => r.why)?.why})`);

  const items = results.filter((r) => SAY[r.state]).map((r) => ({ level: SAY[r.state][0], file: r.url, message: SAY[r.state][1](r) }));
  const add = (file, message) => items.push({ level: "참고", file, message });
  for (const r of results) if (r.asset && r.maxAge >= 86400 && !new URL(r.url).search && !/[.-][\w-]{8,}\.\w+$/.test(r.url)) add(r.url, `브라우저가 ${Math.floor(r.maxAge / 86400)}일 동안 저장해 두는 파일인데 주소에 버전(?v=)이 없다. 고쳐도 다시 온 방문자에게 옛것이 보일 수 있다`);
  for (const note of localNotes(dir)) add("이 PC", note);
  const n = (lv) => items.filter((i) => i.level === lv).length;
  const checked = results.length - unchecked.length;
  if (args.json) console.log(JSON.stringify({ url: base.href, checked, unchecked: unchecked.length, skipped, counts: { 오류: n("오류"), 경고: n("경고"), 참고: n("참고") }, items }, null, 1));
  else {
    console.log(`배포 뒤 최신 화면 확인 — ${base.href}, 비교한 파일 ${checked}개`);
    for (const lv of ["오류", "경고", "참고"]) if (n(lv)) { console.log(`\n[${lv}] ${n(lv)}건`); for (const i of items) if (i.level === lv) console.log(`  ${i.file}  ${i.message}`); }
    if (skipped) console.log(`\n${skipped}개 페이지는 비교하지 않았다. 모두 보려면 --max-pages ${args.maxPages + skipped}`);
    console.log(`\n요약: 최신 ${results.filter((r) => r.state === "ok").length} · 오류 ${n("오류")} · 확인 못 함 ${unchecked.length}`);
    console.log("이미지와 폼·API 는 비교하지 않는다. 이 PC 에서 접속한 결과이며, 방문자 브라우저에 저장된 옛 파일까지는 알 수 없다.");
  }
  return args.strict && n("오류") ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => {
  console.error(`최신 화면 확인 못 함: ${e.message}`);
  process.exitCode = 2;
});
