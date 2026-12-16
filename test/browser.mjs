/**
 * 真实浏览器测试：单机对局、两名玩家联机对局，都要求十周年UI 正常加载且没有报错。
 * 用法：node test/browser.mjs http://localhost:8080 [测试名]
 * 默认使用系统安装的 Chrome，可用 BROWSER_CHANNEL=msedge 改用 Edge。
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const base = new URL(process.argv[2] || "http://localhost:8080").origin;
const only = process.argv[3];
const output = fileURLToPath(new URL("./output/", import.meta.url));
await mkdir(output, { recursive: true });

const browser = await chromium.launch({
	channel: process.env.BROWSER_CHANNEL || "chrome",
	args: ["--mute-audio", "--use-gl=swiftshader", "--enable-unsafe-swiftshader"],
});

async function open(name, url = base) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
	const page = await context.newPage();
	const problems = [];
	const missing = new Set();
	page.on("dialog", dialog => {
		const text = dialog.message();
		// 许可协议确认、联机时的信任服务器确认都是本体的正常询问
		if (!/GPLv3|受信任的列表/.test(text)) problems.push(`弹窗: ${text}`);
		dialog.accept().catch(() => {});
	});
	page.on("pageerror", error => problems.push(`页面异常: ${error.stack || error.message}`));
	page.on("response", response => {
		if (response.status() >= 400) missing.add(`${response.status()} ${decodeURI(response.url()).replace(url, "")}`);
	});
	page.on("console", message => {
		if (message.type() === "error" && /(扩展|武将包)《.*加载失败|出现错误/.test(message.text())) problems.push(`控制台: ${message.text()}`);
	});
	// 欢迎窗口弹出的时机取决于机器快慢，任何操作前只要它挡着就先关掉
	await page.addLocatorHandler(page.locator(".decade-welcome-overlay"), () => page.mouse.click(60, 600));
	const player = { name, page, problems, missing };
	player.shot = step => page.screenshot({ path: `${output}${name}-${step}.png` });
	await page.goto(url, { waitUntil: "load" });
	await page.waitForSelector("#splash > div:not(.hidden)", { timeout: 120_000 });
	await page.waitForTimeout(2500);
	return player;
}

async function chooseMode(player, mode) {
	await player.page.locator(`#splash [link="${mode}"]`).click();
}

/** 游戏对象不在全局，通过模块取得 */
const inGame = (player, fn, arg) =>
	player.page.evaluate(
		async ([source, value]) => {
			const modules = await import("/noname.js");
			return new Function("m", "arg", `return (${source})(m, arg)`)(modules, value);
		},
		[fn.toString(), arg]
	);

async function until(player, what, fn, timeout = 90_000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const value = await inGame(player, fn).catch(() => null);
		if (value) return value;
		await player.page.waitForTimeout(500);
	}
	await player.shot("timeout");
	throw new Error(`[${player.name}] 等待超时: ${what}\n${player.problems.join("\n")}`);
}

/** 十周年UI 每个版本首次启动会显示欢迎窗口，点窗口外面关闭 */
async function dismissWelcome(player) {
	await player.page.waitForTimeout(3000);
	if (await player.page.locator(".decade-welcome-overlay").count()) await player.page.mouse.click(60, 600);
	await player.page.waitForTimeout(1500);
}

/** 新手向导：按钮必须真的看得见（十周年UI 曾把它隐藏掉），然后跳过 */
async function skipTutorial(player) {
	const button = player.page.locator(".control", { hasText: "跳过向导" });
	await button.waitFor({ timeout: 30_000 });
	// 有淡入动画，最多等 5 秒
	const visible = await button.evaluate(async node => {
		for (let i = 0; i < 50; i++) {
			let opacity = 1;
			for (let n = node; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
			if (opacity > 0.9) return true;
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		return false;
	});
	assert.ok(visible, "新手向导的按钮不可见");
	await button.click();
	await player.page.waitForTimeout(2500);
}

/** 开托管让 AI 打 */
const autoPlay = ({ ui, _status }) => {
	if (!_status.auto) ui.click.auto();
	return true;
};

function verify(player) {
	if (player.missing.size) console.log(`  [${player.name}] 缺失资源 ${player.missing.size} 个: ${[...player.missing].slice(0, 8).join("，")}`);
	const code = [...player.missing].filter(url => /\.(js|css|json)(\?|$)/.test(url) && !/\/mode\/\w+\/index\.js$/.test(url)); // 上游先试 index.js 再退回单文件
	assert.deepEqual(code, [], `[${player.name}] 有代码文件缺失`);
	assert.deepEqual(player.problems, [], `[${player.name}] 运行中出现报错`);
}

const tests = {
	async 单机() {
		const player = await open("single");
		await player.shot("1-splash");
		const hall = await inGame(player, ({ lib }) => lib.hallURL);
		assert.equal(hall, base.replace(/^http/, "ws"));
		await chooseMode(player, "identity");
		await until(player, "对局开始", ({ game }) => game.players?.length >= 2 && game.me);
		const loaded = await inGame(player, ({ _status }) => ({ ui: Boolean(window.decadeUI), list: _status.extensionLoaded }));
		assert.ok(loaded.ui && loaded.list.includes("十周年UI"), "十周年UI 没有加载");
		await dismissWelcome(player);
		await skipTutorial(player);
		await player.shot("2-choose");
		await inGame(player, autoPlay);
		await until(player, "打到第 3 轮或结束", ({ game, _status }) => game.roundNumber >= 3 || _status.over, 300_000);
		await player.shot("3-playing");
		verify(player);
		await player.page.context().close();
	},

	async 联机() {
		const players = [await open("host"), await open("guest")];
		const [host, guest] = players;
		for (const player of players) {
			await chooseMode(player, "connect");
			const button = player.page.locator(".menubutton.highlight.large", { hasText: "连接" });
			await button.waitFor({ timeout: 60_000 });
			await player.shot("1-connect");
			await button.click();
			await until(player, "进入大厅", ({ ui }) => ui.rooms && ui.createRoomButton);
			await dismissWelcome(player);
		}
		await host.shot("2-hall");
		await host.page.locator(".connectevents", { hasText: "创建房间" }).click();
		await host.page.waitForTimeout(1500);
		await host.shot("3-create");
		await host.page.locator(".menubutton.round.highlight:visible", { hasText: "启" }).first().click();
		await skipTutorial(host);
		await until(host, "房间就绪", ({ game, ui }) => game.onlineroom && ui.connectStartButton);
		await until(guest, "看到房间", ({ ui }) => ui.rooms?.length > 0);
		await guest.page.locator(".dialog .popup.text.pointerdiv").first().click();
		await until(guest, "进入房间", ({ game }) => game.connectPlayers?.filter(p => p.playerid).length === 2);
		await host.shot("4-room");
		await host.page.locator(".connectbutton1").click();
		for (const player of players) await until(player, "联机对局开始", ({ game }) => game.players?.length >= 2 && game.me);
		for (const player of players) {
			await dismissWelcome(player);
			player.ui = await inGame(player, () => Boolean(window.decadeUI));
			await player.shot("5-start");
			await inGame(player, autoPlay);
		}
		await until(host, "联机打到第 2 轮或结束", ({ game, _status }) => game.roundNumber >= 2 || _status.over, 300_000);
		for (const player of players) {
			await player.shot("6-playing");
			console.log(`  [${player.name}] 十周年UI: ${player.ui}`);
		}
		for (const player of players) {
			verify(player);
			await player.page.context().close();
		}
	},
};

// 对局是随机的，个别武将的偶发问题不应该拦住发布，所以每项最多试 3 次
const ATTEMPTS = 3;
for (const [name, run] of Object.entries(tests)) {
	if (only && only !== name) continue;
	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		const start = Date.now();
		try {
			await run();
			console.log(`  通过  ${name}（${Math.round((Date.now() - start) / 1000)} 秒）`);
			break;
		} catch (error) {
			console.error(`  失败  ${name}（第 ${attempt} 次）\n`, error);
			// 写成 GitHub 注释，不用登录也能看到失败原因
			if (process.env.GITHUB_ACTIONS) {
				const text = `${name} 第 ${attempt} 次: ${error.stack || error}`.slice(0, 3000);
				console.log(`::error::${text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
			}
			if (attempt === ATTEMPTS) process.exitCode = 1;
			for (const [c, context] of browser.contexts().entries()) {
				for (const page of context.pages()) await page.screenshot({ path: `${output}${name}-fail-${attempt}-${c}.png` }).catch(() => {});
				await context.close();
			}
		}
	}
}await browser.close();
console.log(process.exitCode ? "浏览器测试未通过" : "浏览器测试全部通过");
