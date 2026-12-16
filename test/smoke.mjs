/**
 * 接口与联机协议测试。用法：node test/smoke.mjs http://localhost:8080
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import WebSocket from "ws";

const base = new URL(process.argv[2] || "http://localhost:8080");
const EXT = "extension/十周年UI";
let passed = 0;

async function test(name, fn) {
	try {
		await fn();
		passed++;
		console.log(`  通过  ${name}`);
	} catch (error) {
		console.error(`  失败  ${name}\n`, error);
		process.exitCode = 1;
	}
}
const get = (path, init) => fetch(new URL(path, base), init);
const api = async path => (await get(path)).json();

/** fetch 会规范 ../ 并自动加 Cache-Control: no-cache，需要精确控制时发原始请求 */
const rawStatus = (path, headers = {}) =>
	new Promise((resolve, reject) => {
		(base.protocol === "https:" ? https : http).get({ host: base.hostname, port: base.port, path, headers }, res => {
			let body = "";
			res.on("data", chunk => (body += chunk));
			res.on("end", () => resolve({ status: res.statusCode, body }));
		}).on("error", reject);
	});

class Player {
	constructor(key) {
		this.key = key;
		this.messages = [];
		this.ws = new WebSocket(base.href.replace(/^http/, "ws"));
		this.ws.on("message", data => {
			const text = data.toString();
			this.messages.push(text.startsWith("[") ? JSON.parse(text) : [text]);
		});
	}
	async open() {
		await new Promise((resolve, reject) => this.ws.once("open", resolve).once("error", reject));
		this.send("server", "key", [this.key, "test"]);
		const roomlist = await this.wait("roomlist");
		this.events = roomlist[2];
		this.id = roomlist[4];
		return this;
	}
	send(...args) {
		this.ws.send(JSON.stringify(args));
	}
	async wait(type) {
		for (let i = 0; i < 100; i++) {
			const index = this.messages.findIndex(m => m[0] === type);
			if (index !== -1) return this.messages.splice(index, 1)[0];
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(`等待 ${type} 超时`);
	}
}

await test("健康检查", async () => {
	const health = await api("/healthz");
	assert.equal(health.ok, true);
	assert.ok(health.noname && health.decadeUI);
});

await test("网页、压缩与缓存校验", async () => {
	const page = await get("/");
	assert.equal(page.status, 200);
	assert.match(page.headers.get("content-type"), /text\/html/);
	const js = await get("/noname.js", { headers: { "Accept-Encoding": "identity" } });
	assert.match(js.headers.get("content-type"), /javascript/);
	const big = await get("/mode/identity.js");
	assert.equal(big.headers.get("content-encoding"), "gzip");
	assert.match(await big.text(), /identity/);
	const again = await rawStatus("/mode/identity.js", { "Accept-Encoding": "gzip", "If-None-Match": big.headers.get("etag") });
	assert.equal(again.status, 304);
	assert.equal((await get("/不存在.js")).status, 404);
});

await test("素材与分段请求", async () => {
	const image = await get("/image/character/caocao.jpg");
	assert.equal(image.headers.get("content-type"), "image/jpeg");
	assert.ok((await image.arrayBuffer()).byteLength > 1000);
	const part = await get("/image/character/caocao.jpg", { headers: { Range: "bytes=0-99" } });
	assert.equal(part.status, 206);
	assert.equal((await part.arrayBuffer()).byteLength, 100);
});

await test("十周年UI 已内置并默认启用", async () => {
	const config = await api("/game/config.json");
	assert.ok(config.extensions.includes("十周年UI"));
	assert.equal(config["extension_十周年UI_enable"], true);
	const health = await api("/healthz");
	assert.equal((await api(`/${EXT}/info.json`)).version, health.decadeUI);
	assert.equal((await get(`/${EXT}/extension.js`)).status, 200);
});

await test("文件读取接口", async () => {
	assert.equal((await api("/checkFile?fileName=noname.js")).data, "file");
	assert.equal((await api("/checkDir?dir=extension")).data, "directory");
	assert.deepEqual((await api("/checkFile?fileName=none")).data, {});
	const list = await api("/getFileList?dir=extension");
	assert.ok(list.data.folders.includes("十周年UI"));
	const text = await api(`/readFileAsText?fileName=${encodeURIComponent(`${EXT}/info.json`)}`);
	assert.equal(JSON.parse(text.data).name, "十周年UI");
	const bytes = await api("/readFile?fileName=noname.js");
	assert.match(Buffer.from(bytes.data, "base64").toString(), /noname/);
});

await test("不能越权访问", async () => {
	for (const path of ["/../server.mjs", "/..%2fserver.mjs", "/%2e%2e/%2e%2e/etc/passwd", "/..%5cserver.mjs"]) {
		const { status } = await rawStatus(path);
		assert.ok([400, 404].includes(status), `${path} => ${status}`);
	}
	for (const name of ["../server.mjs", "..\\server.mjs", "/../../etc/passwd", "a/../../server.mjs"]) {
		assert.equal((await api(`/readFileAsText?fileName=${encodeURIComponent(name)}`)).success, false, name);
	}
});

await test("文件写入权限", async () => {
	const { fsWrite } = await api("/healthz");
	const write = headers =>
		get("/writeFile", { method: "POST", headers, body: JSON.stringify({ path: "extension/smoke/a.txt", data: [111, 107] }) });
	assert.equal((await write({ Origin: "http://evil.example" })).status, 403);
	assert.equal((await get("/removeDir?dir=extension")).status, 403);
	if (!fsWrite) return assert.equal((await write({ Origin: base.origin })).status, 403);
	const own = { headers: { Origin: base.origin } };
	assert.equal((await (await write(own.headers)).json()).success, true);
	assert.equal(await (await get("/extension/smoke/a.txt")).text(), "ok");
	assert.ok((await api("/getFileList?dir=extension")).data.folders.includes("smoke"));
	assert.equal((await (await get("/removeFile?fileName=noname.js", own)).json()).success, false);
	assert.equal((await (await get("/removeDir?dir=extension/smoke", own)).json()).success, true);
	assert.equal((await get("/extension/smoke/a.txt")).status, 404);
});

await test("联机：建房、进房、双向转发、离开", async () => {
	const host = await new Player("host-key").open();
	host.send("server", "create", "host-key", "房主", "caocao", {}, "identity");
	assert.equal((await host.wait("createroom"))[1], "host-key");
	host.send("server", "config", { mode: "identity" });

	const guest = await new Player("guest-key").open();
	guest.send("server", "enter", "host-key", "客人", "liubei");
	assert.equal((await host.wait("onconnection"))[1], guest.id);

	guest.send("hello");
	const forwarded = await host.wait("onmessage");
	assert.deepEqual([forwarded[1], JSON.parse(forwarded[2])], [guest.id, ["hello"]]);
	host.send("server", "send", guest.id, JSON.stringify(["world"]));
	await guest.wait("world");

	guest.ws.close();
	assert.equal((await host.wait("onclose"))[1], guest.id);
	host.ws.close();
});

await test("联机：异常数据不影响其他人", async () => {
	const bad = await new Player("bad-key").open();
	bad.ws.send("不是 JSON");
	bad.send("server", "events", null, "wrong-key", "join"); // 上游会封禁这个连接的 IP
	bad.send("server", "events", { utc: 1e15, day: 1, hour: 1, content: 1 }, "bad-key", "x");
	bad.ws.send(' [ "\\u0073erver", "events", {"utc":1e15,"day":1,"hour":1,"content":1}, "bad-key", "x"]');
	const broken = await new Player("broken-key").open();
	broken.ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
	await new Promise(resolve => setTimeout(resolve, 500));
	const good = await new Player("good-key").open();
	assert.ok(good.id);
	assert.deepEqual(good.events, [], "格式错误的约战不能广播给其他玩家");
	good.send("server", "events", { utc: Date.now() + 1500, day: 1, hour: 1, content: "正常约战", nickname: "a", avatar: "caocao" }, "good-key", "create");
	assert.equal((await good.wait("updateevents"))[1][0].content, "正常约战");
	await new Promise(resolve => setTimeout(resolve, 1600)); // 等它过期，不留给后面的测试
	good.ws.close();
	bad.ws.close();
	assert.equal((await get("/healthz")).status, 200);
});

console.log(process.exitCode ? "接口测试未通过" : `接口测试全部通过（${passed} 项）`);
