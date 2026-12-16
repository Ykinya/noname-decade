/**
 * 一个端口提供全部功能：游戏网页、文件接口、联机大厅。
 * 不写访问日志，也不记录玩家 IP。
 */
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import send from "send";
import { createServer as createLobby } from "upstream-lobby";
import { handleUpgrade } from "./lobby-ws.mjs";
import { Files, PathError } from "./files.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 8080);
const publicDir = path.resolve(process.env.PUBLIC_DIR || path.join(here, "public"));
const gzipDir = path.resolve(process.env.GZIP_DIR || path.join(here, "gzip"));
const dataDir = path.resolve(process.env.DATA_DIR || path.join(here, "data"));
const allowWrite = /^(1|true|yes|on)$/i.test(process.env.FS_WRITE || "");
const MAX_WRITE = 512 * 1024 * 1024;

if (!Number.isInteger(port) || port < 0 || port > 65535) {
	console.error(`PORT 无效: ${process.env.PORT}`);
	process.exit(1);
}
if (!existsSync(path.join(publicDir, "index.html"))) {
	console.error(`找不到游戏文件: ${publicDir}`);
	process.exit(1);
}

/** 构建时生成的 { 路径: [内容哈希, 是否有 gzip 版本] } */
const manifest = new Map(Object.entries(JSON.parse(readFileSync(path.join(here, "manifest.json"), "utf8"))));
const versions = JSON.parse(readFileSync(path.join(here, "versions.json"), "utf8"));
const health = JSON.stringify({ ok: true, noname: versions.noname.version, decadeUI: versions.decadeUI.version, fsWrite: allowWrite });
const files = new Files({ publicDir, dataDir });

const MEDIA = /\.(png|jpe?g|webp|gif|avif|svg|ico|mp3|ogg|wav|m4a|mp4|webm|woff2?|ttf|otf|skel|atlas)$/i;

function json(res, status, value) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	res.end(JSON.stringify(value));
}

/** 写操作必须来自本站页面，防止别的网站借玩家的浏览器改文件 */
function isSameSite(req) {
	const source = req.headers.origin || req.headers.referer;
	if (!source) return false;
	try {
		const { host } = new URL(source);
		return host === req.headers.host || host === req.headers["x-forwarded-host"];
	} catch {
		return false;
	}
}

async function readJsonBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_WRITE) throw new Error("文件太大");
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const readApi = {
	"/checkFile": q => files.type(q.get("fileName")),
	"/checkDir": q => files.type(q.get("dir")),
	"/getFileList": q => files.list(q.get("dir")),
	// 客户端同时支持字节数组和 base64，后者小得多
	"/readFile": async q => (await files.read(q.get("fileName"))).toString("base64"),
	"/readFileAsText": async q => (await files.read(q.get("fileName"))).toString("utf8"),
};

const writeApi = {
	"/createDir": async q => (await files.createDir(q.get("dir")), true),
	"/removeDir": async q => (await files.remove(q.get("dir"), true), true),
	"/removeFile": async q => (await files.remove(q.get("fileName"), false), true),
	"/writeFile": async (q, req) => {
		if (req.method !== "POST") throw new Error("需要 POST");
		const body = await readJsonBody(req);
		if (!Array.isArray(body?.data)) throw new Error("数据格式错误");
		await files.write(body.path, Buffer.from(body.data));
		return true;
	},
};

async function handleApi(handler, isWrite, url, req, res) {
	if (isWrite && !allowWrite) {
		return json(res, 403, { success: false, code: 403, errorMsg: "EACCES: 服务器未开启文件写入（FS_WRITE=1）" });
	}
	if (isWrite && !isSameSite(req)) {
		return json(res, 403, { success: false, code: 403, errorMsg: "EACCES: 拒绝跨站请求" });
	}
	try {
		json(res, 200, { success: true, code: 200, data: await handler(url.searchParams, req) });
	} catch (error) {
		// 去掉错误信息里的服务器绝对路径
		const message = String(error?.message ?? error).replace(/,? \w+ '.*'$/, "");
		json(res, 200, { success: false, code: 400, errorMsg: message });
	}
}

async function handleStatic(url, req, res) {
	let relative;
	try {
		relative = files.normalize(decodeURIComponent(url.pathname)) || "index.html";
	} catch {
		return json(res, 400, { success: false, code: 400, errorMsg: "无效路径" });
	}

	const found = await files.find(relative);
	if (!found?.stat.isFile()) {
		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
		return res.end("Not Found");
	}

	let { file } = found;
	const entry = found.overlay ? undefined : manifest.get(relative);
	if (entry) res.setHeader("ETag", `"${entry[0]}"`);
	if (entry?.[1]) {
		res.setHeader("Vary", "Accept-Encoding");
		if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
			file = path.join(gzipDir, `${relative}.gz`);
			res.setHeader("ETag", `"${entry[0]}-gz"`);
			res.setHeader("Content-Encoding", "gzip");
		}
	}
	res.setHeader("X-Content-Type-Options", "nosniff");
	// 素材缓存一天；代码每次用 ETag 校验，升级后立即生效
	res.setHeader("Cache-Control", MEDIA.test(relative) && !found.overlay ? "public, max-age=86400" : "no-cache");
	res.setHeader("Content-Type", contentType(relative));

	send(req, encodeURIComponent(path.basename(file)), {
		root: path.dirname(file),
		dotfiles: "allow",
		index: false,
		cacheControl: false,
		// 镜像内文件的修改时间是固定值，只有覆盖层的时间有意义
		lastModified: !entry,
	})
		.on("error", error => {
			if (res.headersSent) return res.destroy();
			for (const name of ["Content-Encoding", "ETag", "Cache-Control"]) res.removeHeader(name);
			res.writeHead(error.status || 500, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Error");
		})
		.pipe(res);
}

const TYPES = {
	html: "text/html; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	ts: "text/plain; charset=utf-8",
	vue: "text/plain; charset=utf-8",
	css: "text/css; charset=utf-8",
	json: "application/json; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	md: "text/plain; charset=utf-8",
	atlas: "text/plain; charset=utf-8",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	avif: "image/avif",
	ico: "image/x-icon",
	mp3: "audio/mpeg",
	ogg: "audio/ogg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	mp4: "video/mp4",
	webm: "video/webm",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	wasm: "application/wasm",
};
function contentType(name) {
	return TYPES[path.extname(name).slice(1).toLowerCase()] || "application/octet-stream";
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url, "http://localhost");
		if (url.pathname === "/healthz") {
			res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
			return res.end(health);
		}
		if (Object.hasOwn(readApi, url.pathname)) return await handleApi(readApi[url.pathname], false, url, req, res);
		if (Object.hasOwn(writeApi, url.pathname)) return await handleApi(writeApi[url.pathname], true, url, req, res);
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405, { Allow: "GET, HEAD" });
			return res.end();
		}
		await handleStatic(url, req, res);
	} catch (error) {
		if (!(error instanceof PathError) && error?.code !== "ERR_INVALID_URL") console.error("请求处理失败:", error?.message);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

server.on("upgrade", (req, socket, head) => {
	socket.on("error", () => socket.destroy());
	handleUpgrade(req, socket, head);
});

const lobby = createLobby({ port });
await lobby.start();
server.listen(port, () => {
	console.log(`无名杀 ${versions.noname.version} + 十周年UI ${versions.decadeUI.version}`);
	console.log(`网页与联机服务已启动，端口 ${server.address().port}，文件写入${allowWrite ? "已开启" : "已关闭"}`);
});

let stopping = false;
async function stop() {
	if (stopping) return;
	stopping = true;
	setTimeout(() => process.exit(0), 3000).unref();
	server.close();
	server.closeAllConnections();
	await lobby.stop().catch(() => {});
	process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
