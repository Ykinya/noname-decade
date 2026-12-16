/**
 * 上游入口 noname/entry 启动时会先尝试加载 /preload.js，这是官方预留的平台接入点。
 * 这里先走浏览器端原有的初始化，再补上容器部署需要的默认值。
 */
import browserReady from "/noname/init/browser.js";

const WRITE_APIS = ["writeFile", "removeFile", "ensureDirectory", "createDir", "removeDir"];

/**
 * 本体在“只显示对话框”时隐藏 #control 以外的区域，而十周年UI 把 #control 改名成了 #dui-controls，
 * 结果新手向导的“跳过 / 继续”按钮看不见，新玩家会卡在第一局。
 */
const STYLE_FIX = `
html #arena.only_dialog.decadeUI > div#dui-controls {
	opacity: 1 !important;
	pointer-events: auto !important;
}`;

export default async function preload(context) {
	const { lib, game } = context;

	const style = document.createElement("style");
	style.textContent = STYLE_FIX;
	document.head.append(style);

	// 上游默认 10 秒没加载完就提示“是否禁用扩展”，首次从远程服务器加载很容易超过
	const key = `${lib.configprefix}loadtime`;
	if (!localStorage.getItem(key)) localStorage.setItem(key, "120000");

	// 选完模式后上游又写死了 10 秒，手机上很容易误弹，点“确定”会关掉十周年UI，所以再多等 110 秒
	const reset = lib.init.reset;
	lib.init.reset = function () {
		if (window.inSplash) return;
		window.resetGameTimeout = setTimeout(() => reset.call(lib.init), 110_000);
	};

	// 本体用 player.setModeState 是否存在来判断模式有没有自定义的状态恢复（只有国战有）。
	// 十周年UI 无条件包了一层，其他模式断线重连或旁观时就会调用不存在的原方法而报错，这里还原成不存在。
	lib.arenaReady?.push(() => {
		const { prototype } = lib.element.Player;
		const wrapped = String(prototype.setModeState).includes("setModeState.apply");
		if (wrapped && lib.config.mode !== "guozhan") delete prototype.setModeState;
	});

	await browserReady(context);

	// 联机地址默认就是当前网站
	lib.hallURL = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;

	// 服务器没开写入时去掉写入接口，让游戏改用浏览器本地存储（自定义背景、音乐等仍可用）
	const health = await fetch("/healthz").then(r => r.json()).catch(() => ({}));
	if (!health.fsWrite) {
		for (const name of WRITE_APIS) delete game[name];
	}
}
