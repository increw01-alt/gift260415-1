// mobile-check.mjs 와 live-check.mjs 가 함께 쓴다: project.yaml 읽기, 사이트 폴더와 HTML 찾기.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const ROOT = process.cwd();
const SKIP_DIRS = new Set([".git", "node_modules", ".claude", "production", ".wrangler", ".next", ".astro", ".cache", "_보관", "_중복파일"]);

/** 점검 자체를 할 수 없는 경우(종료 코드 2). 통과가 아니다 */
export class CannotCheck extends Error {}
export const slash = (p) => p.split(sep).join("/");

/** project.yaml 의 "섹션.키" 값 하나(site-check.py 와 같은 2단계 구조) */
export function config(want) {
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

export function siteRoot() {
  const type = config("site.type") || "static";
  const out = config("site.output_dir");
  if (type !== "static") {
    if (out && existsSync(join(ROOT, out))) return resolve(ROOT, out);
    throw new CannotCheck(`site.type 이 ${type} 인데 빌드 결과 폴더(site.output_dir)가 없다. 먼저 빌드하거나 개발 서버를 켜고 --url 로 점검한다`);
  }
  const dir = resolve(ROOT, config("site.root") || ".");
  return existsSync(dir) ? dir : ROOT;
}

export function findPages(dir) {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (SKIP_DIRS.has(e.name) || e.name.startsWith(".git") ? [] : walk(join(d, e.name))) : /\.html?$/i.test(e.name) ? [join(d, e.name)] : []);
  // 문서 조각(공통 머리글 등)은 뺀다. 얕은 경로부터 본다.
  return walk(dir).filter((f) => /<html[\s>]/i.test(readFileSync(f, "utf8")))
    .sort((a, b) => a.split(sep).length - b.split(sep).length || (a < b ? -1 : 1));
}
