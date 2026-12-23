#!/usr/bin/env node
// 모바일 화면 점검. 설치된 Chrome(또는 Edge)으로 페이지를 실제로 열어 재고 화면을 찍는다. 추가 설치는 필요 없다(Node 22 이상).
// 원칙: 관찰만 한다. 고칠지 말지는 팀장(Claude Code)이 판단한다.
//
//   node .claude/scripts/mobile-check.mjs                        사이트 전체(기본 20쪽까지)
//   node .claude/scripts/mobile-check.mjs index.html faq/index.html   지정한 파일만
//   node .claude/scripts/mobile-check.mjs --url https://example.com ./ faq/   이미 열려 있는 주소(개발 서버, 배포된 사이트). 경로는 앞 빗금 없이
//   옵션: --width 375  --max-pages 20  --strict(오류가 있으면 종료 코드 1)  --json  --no-shots  --chrome <실행 파일>
//
// 종료 코드: 0 점검함, 1 --strict 인데 오류 있음, 2 확인 못 함(브라우저가 없거나 실행 실패. 통과가 아니다)
// 분석·광고 요청(GA, GTM, Google Ads, Meta, Naver)은 막는다. 점검이 방문 통계에 잡히지 않게 하기 위해서다.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";

const ROOT = process.cwd();
const SHOTS = "production/session-logs/mobile-check"; // production/session-logs/ 는 .gitignore 에 있다
const HEIGHT = 812;
const SKIP_DIRS = new Set([".git", "node_modules", ".claude", "production", ".wrangler", ".next", ".astro", ".cache", "_보관", "_중복파일"]);
const BLOCK = ["google-analytics.com", "googletagmanager.com", "analytics.google.com", "googleadservices.com", "doubleclick.net", "googlesyndication.com", "connect.facebook.net", "facebook.com", "wcs.naver.net", "wcs.naver.com", "clarity.ms", "hotjar.com"];
const MIME = { ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif", ".gif": "image/gif", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff" };

class CannotCheck extends Error {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slash = (p) => p.split(sep).join("/");

function parseArgs(argv) {
  const a = { pages: [], width: 375, maxPages: 20, strict: false, json: false, shots: true, url: "", chrome: "" };
  const value = { "--width": "width", "--max-pages": "maxPages", "--url": "url", "--chrome": "chrome" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (value[k]) { const v = argv[++i]; a[value[k]] = typeof a[value[k]] === "number" ? Number(v) : v; }
    else if (k === "--strict") a.strict = true;
    else if (k === "--json") a.json = true;
    else if (k === "--no-shots") a.shots = false;
    else if (k.startsWith("--")) throw new CannotCheck(`모르는 옵션: ${k}`);
    else a.pages.push(k);
  }
  if (!(a.width >= 200) || !(a.maxPages >= 1)) throw new CannotCheck("--width 와 --max-pages 는 숫자로 적는다");
  return a;
}

/** project.yaml 의 "섹션.키" 값 하나(site-check.py 와 같은 2단계 구조) */
function config(want) {
  const file = join(ROOT, "project.yaml");
  if (!existsSync(file)) return "";
  let section = "";
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (/^[A-Za-z_][\w-]*:/.test(line)) { section = line.split(":")[0]; continue; }
    const m = line.match(/^\s+([A-Za-z_][\w-]*):\s*(.*)$/);
    if (m && `${section}.${m[1]}` === want) { const q = m[2].match(/^(["'])(.*?)\1/); return q ? q[2] : m[2].replace(/(^|\s+)#.*$/, "").trim(); }
  }
  return "";
}

function siteRoot() {
  const type = config("site.type") || "static";
  const out = config("site.output_dir");
  if (type !== "static") {
    if (out && existsSync(join(ROOT, out))) return resolve(ROOT, out);
    throw new CannotCheck(`site.type 이 ${type} 인데 빌드 결과 폴더(site.output_dir)가 없다. 먼저 빌드하거나 개발 서버를 켜고 --url 로 점검한다`);
  }
  const dir = resolve(ROOT, config("site.root") || ".");
  return existsSync(dir) ? dir : ROOT;
}

function findPages(dir) {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (SKIP_DIRS.has(e.name) || e.name.startsWith(".git") ? [] : walk(join(d, e.name))) : /\.html?$/i.test(e.name) ? [join(d, e.name)] : []);
  // 문서 조각(공통 머리글 등)은 뺀다. 얕은 경로부터 본다.
  return walk(dir).filter((f) => /<html[\s>]/i.test(readFileSync(f, "utf8")))
    .sort((a, b) => a.split(sep).length - b.split(sep).length || (a < b ? -1 : 1));
}

/** 사이트 루트를 임시 주소로 연다. /css/... 같은 절대 경로가 실제와 같게 동작한다. 이 PC 에서만 접속된다. */
function serve(dir) {
  const server = createServer((req, res) => {
    let path = "";
    try { path = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { /* 잘못된 주소는 404 */ }
    const base = resolve(join(dir, path));
    const inside = base === dir || base.startsWith(dir + sep);
    const file = inside && path ? [base, `${base}.html`, join(base, "index.html")].find((p) => existsSync(p) && statSync(p).isFile()) : null;
    if (!file) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": MIME[extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(readFileSync(file));
  });
  return new Promise((ok, no) => { server.on("error", no); server.listen(0, "127.0.0.1", () => ok(server)); });
}

function findChrome(given) {
  if (given) return existsSync(given) ? given : null;
  const { PROGRAMFILES: a, "PROGRAMFILES(X86)": b, LOCALAPPDATA: c, CHROME_PATH: env } = process.env;
  return [env,
    ...[a, b, c].filter(Boolean).map((d) => join(d, "Google/Chrome/Application/chrome.exe")),
    ...[a, b].filter(Boolean).map((d) => join(d, "Microsoft/Edge/Application/msedge.exe")),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  ].find((p) => p && existsSync(p)) || null;
}

async function launch(exe) {
  if (typeof WebSocket === "undefined") throw new CannotCheck(`Node 22 이상이 필요하다(지금 ${process.version})`);
  const profile = mkdtempSync(join(tmpdir(), "mobile-check-"));
  const proc = spawn(exe, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--hide-scrollbars", "--mute-audio",
    `--host-resolver-rules=${BLOCK.flatMap((h) => [`MAP ${h} ~NOTFOUND`, `MAP *.${h} ~NOTFOUND`]).join(",")}`, "about:blank"], { stdio: "ignore" });
  let gone = null;
  proc.on("error", (e) => { gone = e.message; });
  proc.on("exit", (code) => { gone ??= `종료 코드 ${code}`; });
  const portFile = join(profile, "DevToolsActivePort");
  let ws = null;
  const close = async () => {
    try { ws?.send(JSON.stringify({ id: 0, method: "Browser.close" })); } catch { /* 이미 닫힘 */ }
    for (let i = 0; i < 30 && gone === null; i++) await sleep(100);
    if (gone === null) proc.kill();
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* 임시 폴더라 남아도 된다 */ }
  };
  try {
    let lines = [];
    for (let i = 0; i < 150 && lines.length < 2; i++) {
      if (gone !== null) throw new CannotCheck(`브라우저가 켜지지 않았다(${gone})`);
      try { lines = readFileSync(portFile, "utf8").split("\n").filter(Boolean); } catch { /* 아직 */ }
      if (lines.length < 2) await sleep(100);
    }
    if (lines.length < 2) throw new CannotCheck("브라우저가 15초 안에 준비되지 않았다");
    ws = new WebSocket(`ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new CannotCheck("브라우저에 연결하지 못했다")); });
  } catch (e) { await close(); throw e; }
  let seq = 0;
  const waiting = new Map(), listeners = new Set();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (!d.id) { for (const fn of listeners) fn(d); return; }
    const w = waiting.get(d.id);
    if (!w) return;
    waiting.delete(d.id);
    if (d.error) w.no(new Error(d.error.message)); else w.ok(d.result);
  };
  ws.onclose = () => { for (const w of waiting.values()) w.no(new CannotCheck("브라우저 연결이 끊겼다")); waiting.clear(); };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    const id = ++seq;
    const timer = setTimeout(() => { waiting.delete(id); no(new Error(`${method} 응답 없음(30초)`)); }, 30000);
    waiting.set(id, { ok: (v) => { clearTimeout(timer); ok(v); }, no: (e) => { clearTimeout(timer); no(e); } });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return { send, listeners, close };
}

/** 페이지 안에서 실행된다. 화면 폭 W 기준으로 재서 돌려준다. */
async function measure(W) {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const doc = document.documentElement;
  const go = (y) => window.scrollTo({ top: y, behavior: "instant" });
  // 스크롤해야 나오는 이미지·연출을 부른다
  for (let y = 0, n = 0; y < doc.scrollHeight && n < 40; y += 700, n++) { go(y); await pause(40); }
  await Promise.race([Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; }))), pause(3000)]);
  const visible = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && Number(s.opacity) > 0; };
  const name = (el) => el.id ? `#${el.id}` : el.tagName.toLowerCase() + [...el.classList].slice(0, 2).map((c) => `.${c}`).join("");
  const text = (el) => (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 24);
  const all = [...document.body.querySelectorAll("*")];
  const out = { clientWidth: doc.clientWidth, scrollWidth: Math.max(doc.scrollWidth, document.body.scrollWidth), height: doc.scrollHeight };

  go(0); await pause(50);
  // 자기 안에서 가로로 넘기거나 잘라 내는 상자에 든 요소는 뺀다
  const contained = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return true; return false; };
  const over = all.filter((el) => visible(el) && el.getBoundingClientRect().right > W + 1 && !contained(el));
  out.wide = over.filter((el) => !over.includes(el.parentElement)).slice(0, 3).map((el) => `${name(el)}(오른쪽 끝 ${Math.round(el.getBoundingClientRect().right)}px)`);

  out.images = [...document.images].filter((i) => i.complete && i.naturalWidth === 0 && i.currentSrc).map((i) => i.currentSrc.slice(0, 120));
  const leaf = all.filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && !["SCRIPT", "STYLE", "NOSCRIPT", "TITLE"].includes(el.tagName) && visible(el));
  const small = leaf.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 12);
  out.small = { count: small.length, sample: small.slice(0, 2).map((el) => `"${text(el)}" ${parseFloat(getComputedStyle(el).fontSize)}px`) };
  // 문장 속 링크는 뺀다(글줄 높이를 따른다)
  const tap = all.filter((el) => el.matches("a[href],button,input:not([type=hidden]),select,textarea,[role=button]") && visible(el) && getComputedStyle(el).display !== "inline" && !el.closest("label"))
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && (r.width < 24 || r.height < 24); }); // 1px 는 화면 낭독기용 숨김 링크
  out.tap = { count: tap.length, sample: tap.slice(0, 3).map((el) => { const r = el.getBoundingClientRect(); return `${name(el)} "${text(el)}" ${Math.round(r.width)}x${Math.round(r.height)}`; }) };

  // 맨 아래로 내렸을 때 하단 고정 바가 마지막 글을 가리는가
  go(doc.scrollHeight); await pause(150);
  const vh = doc.clientHeight;
  const bars = all.filter((el) => getComputedStyle(el).position === "fixed" && visible(el)).filter((el) => { const r = el.getBoundingClientRect(); return r.width >= W * 0.6 && r.bottom >= vh - 2 && r.top > vh / 2; });
  out.covered = leaf.filter((el) => !bars.some((b) => b.contains(el))).filter((el) => {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (y < 0 || y > vh || x < 0 || x > W) return false;
    const top = document.elementFromPoint(x, y);
    return bars.some((b) => b.contains(top));
  }).slice(0, 2).map(text);
  go(0); await pause(50);
  return out;
}

async function openPage(browser, url, { width, shot }) {
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => browser.send(m, p, sessionId);
  const seen = { errors: [], blocked: 0, status: 0 };
  let loaded;
  const load = new Promise((r) => { loaded = r; });
  const listen = (d) => {
    if (d.sessionId !== sessionId) return;
    if (d.method === "Fetch.requestPaused") { seen.blocked++; s("Fetch.failRequest", { requestId: d.params.requestId, errorReason: "BlockedByClient" }).catch(() => {}); }
    if (d.method === "Runtime.exceptionThrown") { const x = d.params.exceptionDetails; seen.errors.push((x.exception?.description || x.text || "").split("\n")[0].slice(0, 140)); }
    if (d.method === "Network.responseReceived" && d.params.type === "Document" && !seen.status) seen.status = d.params.response.status;
    if (d.method === "Page.loadEventFired") loaded(true);
  };
  browser.listeners.add(listen);
  try {
    await Promise.all([s("Page.enable"), s("Runtime.enable"), s("Network.enable"),
      s("Fetch.enable", { patterns: BLOCK.flatMap((h) => [{ urlPattern: `*://${h}/*` }, { urlPattern: `*://*.${h}/*` }]) }),
      s("Emulation.setDeviceMetricsOverride", { width, height: HEIGHT, deviceScaleFactor: 1, mobile: true }),
      s("Emulation.setTouchEmulationEnabled", { enabled: true })]);
    const nav = await s("Page.navigate", { url });
    if (nav.errorText) throw new Error(nav.errorText);
    const timer = setTimeout(() => loaded(false), 15000);
    const complete = await load;
    clearTimeout(timer); // 남겨 두면 점검이 끝나도 프로그램이 15초 동안 닫히지 않는다
    await sleep(300);
    if (seen.status >= 400) throw new Error(`응답 코드 ${seen.status}`);
    const r = await s("Runtime.evaluate", { expression: `(${measure})(${width})`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    if (shot) {
      const png = await s("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.max(width, Math.min(r.result.value.clientWidth, 1000)), height: Math.min(Math.max(r.result.value.height, HEIGHT), 12000), scale: 1 } });
      writeFileSync(shot, Buffer.from(png.data, "base64"));
    }
    return { ...r.result.value, ...seen, complete };
  } finally {
    browser.listeners.delete(listen);
    await browser.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

function judge(file, m, width, add) {
  if (!m.complete) add("참고", file, "15초 안에 다 열리지 않아 그때까지의 화면으로 쟀다");
  if (m.clientWidth > width + 1) add("오류", file, `모바일 viewport 설정이 없거나 고정 폭이다(화면 ${width}px 를 ${m.clientWidth}px 로 그림). 글자가 작게 줄어 보인다`);
  else if (m.scrollWidth > width + 1) add("오류", file, `가로 넘침: 내용 폭 ${m.scrollWidth}px > 화면 ${width}px${m.wide.length ? ` — ${m.wide.join(", ")}` : ""}`);
  else if (m.wide.length) add("참고", file, `화면 오른쪽 밖으로 나가 잘리는 요소: ${m.wide.join(", ")}`);
  if (m.covered.length) add("경고", file, `하단 고정 바에 가림: 맨 아래에서 ${m.covered.map((t) => `"${t}"`).join(", ")}`);
  if (m.images.length) add("경고", file, `열리지 않은 이미지 ${m.images.length}개: ${m.images.slice(0, 2).join(", ")}`);
  if (m.errors.length) add("경고", file, `스크립트 오류 ${m.errors.length}건: ${m.errors[0]}`);
  if (m.tap.count) add("참고", file, `누르는 영역이 24px 보다 작음 ${m.tap.count}개: ${m.tap.sample.join(", ")}`);
  if (m.small.count) add("참고", file, `글자 크기 12px 미만 ${m.small.count}곳: ${m.small.sample.join(", ")}`);
}

/** 머리글·바닥글처럼 여러 쪽에 똑같이 나온 내용은 한 줄로 묶는다 */
function grouped(items) {
  const by = new Map();
  for (const i of items) by.set(i.message, [...(by.get(i.message) || []), i.file]);
  return by;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const exe = findChrome(args.chrome);
  if (!exe) throw new CannotCheck("Chrome 이나 Edge 를 찾지 못했다. 설치하거나 --chrome 으로 실행 파일을 알려 준다");
  let pages, skipped = 0, server = null, browser = null;
  if (args.url) {
    const base = args.url.endsWith("/") ? args.url : `${args.url}/`;
    // Windows 의 Git Bash 는 /faq/ 를 C:/Program Files/Git/faq/ 로 바꿔서 넘긴다
    const drive = args.pages.find((p) => /^[a-z]:[\\/]/i.test(p));
    if (drive) throw new CannotCheck(`--url 의 페이지 경로는 앞 빗금 없이 적는다(예: faq/). 받은 값: ${drive}`);
    pages = (args.pages.length ? args.pages : [""]).map((p) => { const u = new URL(p.replace(/^\//, ""), base).href; return { file: u, url: u }; });
  } else {
    const dir = siteRoot();
    const files = args.pages.length ? args.pages.map((p) => resolve(ROOT, p)) : findPages(dir);
    for (const f of files) if (!existsSync(f) || !(f.startsWith(dir + sep))) throw new CannotCheck(`사이트 폴더(${slash(relative(ROOT, dir)) || "."}) 안에 없는 파일: ${slash(relative(ROOT, f))}`);
    if (!files.length) throw new CannotCheck("점검할 HTML 이 없다");
    server = await serve(dir);
    pages = files.map((f) => ({ file: slash(relative(ROOT, f)), url: `http://127.0.0.1:${server.address().port}/${slash(relative(dir, f)).split("/").map(encodeURIComponent).join("/").replace(/(^|\/)index\.html$/, "$1")}` }));
  }
  if (pages.length > args.maxPages) { skipped = pages.length - args.maxPages; pages = pages.slice(0, args.maxPages); }
  const items = [];
  const add = (level, file, message) => items.push({ level, file, message });
  let blocked = 0;
  try {
    browser = await launch(exe);
    if (args.shots) mkdirSync(join(ROOT, SHOTS), { recursive: true });
    for (const p of pages) {
      const shot = args.shots ? join(ROOT, SHOTS, `${p.file.replace(/^https?:\/\//, "").replace(/[^\p{L}\p{N}.-]+/gu, "_")}-${args.width}.png`) : "";
      try { const m = await openPage(browser, p.url, { width: args.width, shot }); blocked += m.blocked; judge(p.file, m, args.width, add); }
      catch (e) { if (e instanceof CannotCheck) throw e; add("오류", p.file, `페이지를 점검하지 못함: ${e.message.split("\n")[0]}`); }
    }
  } finally { if (browser) await browser.close(); if (server) { server.closeAllConnections?.(); server.close(); } }

  const n = (lv) => items.filter((i) => i.level === lv).length;
  if (args.json) console.log(JSON.stringify({ width: args.width, pages: pages.length, skipped, blocked, shots: args.shots ? SHOTS : null, counts: { 오류: n("오류"), 경고: n("경고"), 참고: n("참고") }, items }, null, 1));
  else {
    console.log(`모바일 화면 점검 — ${pages.length}쪽, 폭 ${args.width}px`);
    for (const lv of ["오류", "경고", "참고"]) if (n(lv)) { console.log(`\n[${lv}] ${n(lv)}건`); for (const [msg, files] of grouped(items.filter((i) => i.level === lv))) console.log(`  ${files[0]}${files.length > 1 ? ` 외 ${files.length - 1}쪽` : ""}  ${msg}`); }
    if (skipped) console.log(`\n${skipped}개 페이지는 열지 않았다. 모두 보려면 --max-pages ${pages.length + skipped}`);
    console.log(`\n요약: 오류 ${n("오류")} · 경고 ${n("경고")} · 참고 ${n("참고")}${blocked ? ` · 막은 분석·광고 요청 ${blocked}건` : ""}`);
    if (args.shots) console.log(`캡처: ${SHOTS}/ — 보기 좋은지는 캡처를 직접 보고 판단한다. 하단 고정 바는 첫 화면 자리(본문 중간)에 찍힌다.`);
    console.log("Chrome 의 모바일 흉내로 본 결과다. 실제 휴대폰(iOS Safari 등)과 폼 전송은 확인하지 못한다.");
  }
  return args.strict && n("오류") ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => {
  console.error(`모바일 화면 확인 못 함: ${e.message}`);
  process.exitCode = 2;
});
