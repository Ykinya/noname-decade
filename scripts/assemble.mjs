/**
 * 按 versions.json 下载上游发布包，校验、解压、合并成可直接运行的目录：
 *
 *   dist/server.mjs      HTTP + 文件接口 + 联机大厅（已打包依赖）
 *   dist/manifest.json   文件哈希
 *   dist/versions.json
 *   dist/media/          图片、音频、字体（很少变化，单独一层镜像）
 *   dist/code/           其余文件
 *   dist/gzip/           预压缩的文本文件
 *
 * 加 --flat 会把 media 和 code 合并到 dist/public，方便不用 Docker 时直接运行。
 * 用 CACHE_DIR 指定下载缓存目录。
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import { build } from "esbuild";
import yauzl from "yauzl";

const gzip = promisify(gzipCallback);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const cache = path.resolve(process.env.CACHE_DIR || path.join(root, ".cache"));
const work = path.join(dist, "public");
const flat = process.argv.includes("--flat");
const versions = JSON.parse(await fs.readFile(path.join(root, "versions.json"), "utf8"));

const MEDIA = /\.(png|jpe?g|webp|gif|avif|ico|mp3|ogg|wav|m4a|mp4|webm|woff2?|ttf|otf|skel)$/i;
const TEXT = /\.(js|mjs|ts|vue|css|json|html|txt|md|svg|atlas)$/i;
const FIXED_TIME = new Date("2000-01-01T00:00:00Z");

async function sha256(file) {
	const hash = createHash("sha256");
	await pipeline(createReadStream(file), hash);
	return hash.digest("hex");
}

async function download(url, name, expected) {
	const file = path.join(cache, name);
	await fs.mkdir(cache, { recursive: true });
	if (await fs.stat(file).catch(() => null)) {
		if (!expected || (await sha256(file)) === expected) return file;
		console.log(`缓存校验不符，重新下载 ${name}`);
	}
	for (let attempt = 1; ; attempt++) {
		try {
			console.log(`下载 ${url}`);
			const response = await fetch(url);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			await pipeline(Readable.fromWeb(response.body), createWriteStream(`${file}.part`));
			if (expected && (await sha256(`${file}.part`)) !== expected) throw new Error("sha256 校验失败");
			await fs.rename(`${file}.part`, file);
			return file;
		} catch (error) {
			if (attempt === 4) throw new Error(`下载失败 ${url}: ${error.message}`);
			console.log(`第 ${attempt} 次失败（${error.message}），重试`);
			await new Promise(resolve => setTimeout(resolve, attempt * 3000));
		}
	}
}

/** 没有 UTF-8 标记的压缩包可能是 GBK 文件名 */
function decodeName(buffer) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		return new TextDecoder("gb18030").decode(buffer);
	}
}

async function extract(zipFile, target, mapName = name => name) {
	const zip = await promisify(yauzl.open)(zipFile, { lazyEntries: true, decodeStrings: false });
	const openStream = promisify(zip.openReadStream.bind(zip));
	const made = new Set();
	let count = 0;
	await new Promise((resolve, reject) => {
		zip.on("error", reject);
		zip.on("end", resolve);
		zip.on("entry", async entry => {
			try {
				const name = mapName(decodeName(entry.fileName ?? entry.fileNameRaw).replaceAll("\\", "/"));
				if (name && !name.endsWith("/")) {
					const file = path.resolve(target, name);
					if (!file.startsWith(target + path.sep)) throw new Error(`压缩包含非法路径: ${name}`);
					const dir = path.dirname(file);
					if (!made.has(dir)) {
						await fs.mkdir(dir, { recursive: true });
						made.add(dir);
					}
					await pipeline(await openStream(entry), createWriteStream(file));
					count++;
				}
				zip.readEntry();
			} catch (error) {
				reject(error);
			}
		});
		zip.readEntry();
	});
	return count;
}

async function listNames(zipFile) {
	const names = [];
	await extract(zipFile, work, name => (names.push(name), null));
	return names;
}

function compareVersions(a, b) {
	const [x, y] = [a, b].map(v => v.split(".").map(n => parseInt(n, 10) || 0));
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
	}
	return 0;
}

async function replaceInFile(file, from, to) {
	const text = await fs.readFile(file, "utf8");
	if (!text.includes(from)) throw new Error(`${path.basename(file)} 里找不到要修改的内容，上游可能改了结构: ${from}`);
	await fs.writeFile(file, text.replace(from, () => to));
}

async function* walk(dir, prefix = "") {
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const relative = prefix + entry.name;
		if (entry.isDirectory()) yield* walk(path.join(dir, entry.name), `${relative}/`);
		else if (entry.isFile()) yield relative;
	}
}

// 1. 下载
const nonameZip = await download(versions.noname.url, `noname-${versions.noname.version}.zip`, versions.noname.sha256);
const decadeZip = await download(versions.decadeUI.url, `decadeUI-${versions.decadeUI.version}.zip`, versions.decadeUI.sha256);
const raw = `https://raw.githubusercontent.com/${versions.noname.repo}/${versions.noname.tag}/packages/server/src`;
const lobbySource = path.join(cache, `server-${versions.noname.version}`);
await fs.mkdir(path.join(lobbySource, "server"), { recursive: true });
for (const name of ["server/createServer.ts", "types.ts"]) {
	await download(`${raw}/${name}`, `server-${versions.noname.version}/${name}`);
}

// 2. 游戏本体
await fs.rm(dist, { recursive: true, force: true });
await fs.mkdir(work, { recursive: true });
console.log(`解压无名杀 ${versions.noname.version}`);
console.log(`  ${await extract(nonameZip, work)} 个文件`);

// 3. 十周年UI：压缩包里可能多套一层目录，以 info.json 和 extension.js 所在位置为准
console.log(`解压十周年UI ${versions.decadeUI.version}`);
const names = await listNames(decadeZip);
const base = names
	.filter(name => /(^|\/)extension\.js$/.test(name))
	.map(name => name.slice(0, -"extension.js".length))
	.filter(prefix => names.includes(`${prefix}info.json`))
	.sort((a, b) => a.length - b.length)[0];
if (base === undefined) throw new Error("十周年UI 发布包里找不到 extension.js 和 info.json");
const staging = path.join(dist, "decade");
console.log(`  ${await extract(decadeZip, staging, name => (name.startsWith(base) ? name.slice(base.length) : null))} 个文件`);
const info = JSON.parse(await fs.readFile(path.join(staging, "info.json"), "utf8"));
if (!info.name || /[\\/:]/.test(info.name)) throw new Error("十周年UI 的 info.json 缺少有效名称");
if (info.minNonameVersion && compareVersions(versions.noname.version, info.minNonameVersion) < 0) {
	throw new Error(`十周年UI ${info.version} 需要无名杀 ${info.minNonameVersion} 以上`);
}
const extensionDir = path.join(work, "extension", info.name);
await fs.rm(extensionDir, { recursive: true, force: true });
await fs.mkdir(path.dirname(extensionDir), { recursive: true });
await fs.rename(staging, extensionDir);

// 断线重连时如果正在询问无懈可击，事件里没有牌的信息，十周年UI 会报错，这里改为显示通用提示。
// 找不到匹配说明上游可能已经修复，不影响构建。
const promptFile = path.join(extensionDir, "src/ui/cardPrompt.js");
const promptCode = await fs.readFile(promptFile, "utf8").catch(() => "");
const promptFixed = promptCode.replace(
	/(\w+)=>\{const (\w+)=\1\.getParent\?\.\(\),(\w+)=\2\?\._info_map,/,
	(match, event) => match.replace("{const ", `{if(!${event}.getParent?.()?._info_map)return[{text:"是否使用"},{text:"无懈可击",style:"phase"},{text:"？"}];const `)
);
if (promptFixed !== promptCode) await fs.writeFile(promptFile, promptFixed);
else console.warn("十周年UI 的无懈可击提示没有匹配到，跳过修补");

// 4. 默认启用十周年UI（只影响新玩家，玩家自己的设置优先）
const configFile = path.join(work, "game/config.json");
const config = JSON.parse(await fs.readFile(configFile, "utf8"));
if (!Array.isArray(config.extensions)) throw new Error("game/config.json 里没有 extensions，上游可能改了结构");
if (!config.extensions.includes(info.name)) config.extensions.push(info.name);
config[`extension_${info.name}_enable`] = true;
// 首次打开先显示模式选择（联机入口在那里），而不是直接进身份场
config.show_splash = "init";
// 联机地址会自动填成当前网站，不需要每次询问邀请链接
((config.mode_config ??= {}).connect ??= {}).read_clipboard = false;
// 上游默认没有背景，换成和十周年UI 风格一致的“新杀”
if (await fs.stat(path.join(work, "image/background/xinsha_bg.jpg")).catch(() => null)) config.image_background = "xinsha_bg";
// 直接用十周年UI 推荐的布局，省去首次启动的询问弹窗
const constants = await fs.readFile(path.join(extensionDir, "src/core/constants.js"), "utf8").catch(() => "");
const alias = constants.match(/([\w$]+) as RECOMMENDED_LAYOUT\b/)?.[1] ?? "RECOMMENDED_LAYOUT";
const layout = constants.match(new RegExp(`(?:^|[\\s,])${alias.replaceAll("$", "\\$")}\\s*=\\s*["'](\\w+)["']`))?.[1];
if (layout) config.layout = layout;
else console.warn("没有识别出十周年UI 的推荐布局，保持默认");
await fs.writeFile(configFile, JSON.stringify(config, null, "\t"));
console.log(`  默认布局 ${config.layout}`);

// 5. 上游的即时编译 worker 只对 localhost 生效，但在其他地址上会弹窗报错或多刷新一次，所以直接跳过
const scopeLine = 'const scope = new URL("./", location.href).toString();';
await replaceInFile(path.join(work, "index.html"), scopeLine, `if (!["localhost", "127.0.0.1"].includes(location.hostname)) return;\n  ${scopeLine}`);

await fs.appendFile(path.join(work, "index.html"), await fs.readFile(path.join(root, "client/loading.html"), "utf8"));

// 6. 平台接入脚本
await fs.access(path.join(work, "noname/init/browser.js"));
await fs.copyFile(path.join(root, "client/preload.js"), path.join(work, "preload.js"));

// 7. 打包服务端：上游联机代码原样使用，只把它的 ws 换成共用端口的版本
await build({
	entryPoints: [path.join(root, "server/index.mjs")],
	outfile: path.join(dist, "server.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "warning",
	banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
	plugins: [
		{
			name: "upstream-lobby",
			setup(b) {
				b.onResolve({ filter: /^upstream-lobby$/ }, () => ({ path: path.join(lobbySource, "server/createServer.ts") }));
				b.onResolve({ filter: /^ws$/ }, args => {
					if (args.importer.startsWith(lobbySource)) return { path: path.join(root, "server/lobby-ws.mjs") };
				});
			},
		},
	],
});

// 8. 哈希、预压缩，并按素材和代码分层
console.log("生成哈希和压缩文件");
const manifest = {};
const queue = [];
for await (const name of walk(work)) queue.push(name);
queue.sort();
const order = [...queue];
async function worker() {
	for (let name; (name = queue.pop()); ) {
		const file = path.join(work, name);
		const data = await fs.readFile(file);
		let compressed = false;
		if (TEXT.test(name) && data.length > 1024) {
			const target = path.join(dist, "gzip", `${name}.gz`);
			await fs.mkdir(path.dirname(target), { recursive: true });
			await fs.writeFile(target, await gzip(data, { level: 9 }));
			await fs.utimes(target, FIXED_TIME, FIXED_TIME);
			compressed = true;
		}
		manifest[name] = [createHash("sha256").update(data).digest("hex").slice(0, 16), compressed ? 1 : 0];
		// 固定修改时间，内容没变的镜像层就不会变，升级时只需拉取变化的部分
		await fs.utimes(file, FIXED_TIME, FIXED_TIME);
		if (!flat) {
			const target = path.join(dist, MEDIA.test(name) ? "media" : "code", name);
			await fs.mkdir(path.dirname(target), { recursive: true });
			await fs.rename(file, target);
		}
	}
}
await Promise.all(Array.from({ length: 16 }, worker));
if (!flat) await fs.rm(work, { recursive: true });
await fs.writeFile(path.join(dist, "manifest.json"), JSON.stringify(Object.fromEntries(order.map(name => [name, manifest[name]]))));
await fs.copyFile(path.join(root, "versions.json"), path.join(dist, "versions.json"));
console.log(`完成：${order.length} 个文件，输出到 ${dist}`);
