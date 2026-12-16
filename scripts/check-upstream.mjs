/**
 * 查询两个上游仓库的最新正式发布，有变化时更新 versions.json。
 * 在 GitHub Actions 里会输出 changed / noname / decadeui / tag。
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const FILE = new URL("../versions.json", import.meta.url);

async function latest(repo, pickAsset) {
	const headers = { Accept: "application/vnd.github+json", "User-Agent": "noname-decade-docker" };
	if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
	const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
	if (!response.ok) throw new Error(`${repo}: GitHub 返回 HTTP ${response.status}`);
	const release = await response.json();
	const asset = release.assets.find(pickAsset);
	if (!asset) throw new Error(`${repo} ${release.tag_name}: 没有找到发布包`);
	if (!asset.digest?.startsWith("sha256:")) throw new Error(`${repo} ${release.tag_name}: 缺少 sha256`);
	const version = release.tag_name.replace(/^v/, "");
	if (!/^\d+(\.\d+)+[\w.-]*$/.test(version)) throw new Error(`${repo}: 无法识别的版本号 ${release.tag_name}`);
	return { repo, tag: release.tag_name, version, url: asset.browser_download_url, sha256: asset.digest.slice(7) };
}

const [noname, decadeUI] = await Promise.all([
	latest("libnoname/noname", asset => asset.name === "noname.full.zip"),
	latest("zziyoo/decadeUI", asset => asset.name.endsWith(".zip")),
]);

const next = `${JSON.stringify({ noname, decadeUI }, null, "\t")}\n`;
let previous = "";
try {
	previous = readFileSync(FILE, "utf8").replaceAll("\r\n", "\n");
} catch {}
const changed = next !== previous;
if (changed) writeFileSync(FILE, next);

const tag = `${noname.version}-ui${decadeUI.version}`;
console.log(`无名杀 ${noname.version}，十周年UI ${decadeUI.version}，${changed ? "有更新" : "没有变化"}`);
if (process.env.GITHUB_OUTPUT) {
	appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\nnoname=${noname.version}\ndecadeui=${decadeUI.version}\ntag=${tag}\n`);
}
