/**
 * 构建时用来顶替上游服务端 import 的 "ws"。
 *
 * 上游的 createServer() 会自己 new WebSocketServer({ port }) 监听一个独立端口。
 * 这里换成不监听端口的版本，由主 HTTP 服务把 upgrade 请求交进来，
 * 这样网页和联机共用一个端口，而上游代码一行都不用改，升级时不会冲突。
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer as RealServer } from "ws";

export { WebSocket };

const MAX_PAYLOAD = 32 * 1024 * 1024;

/**
 * 上游会把约战内容、头像等原样广播给所有人，类型不对时每个客户端都会报错，
 * 一条恶意消息就能让整个大厅不可用，所以在进入上游之前丢弃。
 */
function isMalformed(raw) {
	let message;
	try {
		message = JSON.parse(raw);
	} catch {
		return false; // 交给上游按原有方式拒绝
	}
	if (!Array.isArray(message) || message[0] !== "server") return false;
	const [, type, ...args] = message;
	const isText = (value, max) => typeof value === "string" && value.length <= max;
	switch (type) {
		case "events": {
			const event = args[0];
			if (typeof event === "string") return false;
			return !(
				event &&
				isText(event.content, 500) &&
				[event.utc, event.day, event.hour].every(Number.isFinite) &&
				(event.avatar == null || isText(event.avatar, 200))
			);
		}
		case "create":
		case "enter":
			return args[2] != null && !isText(args[2], 200);
		case "changeAvatar":
			return args[1] != null && !isText(args[1], 200);
		default:
			return false;
	}
}

/** @type {WebSocketServer | undefined} */
let current;

export function handleUpgrade(req, socket, head) {
	if (!current) return socket.destroy();
	current.real.handleUpgrade(req, socket, head, ws => current.accept(ws));
}

export class WebSocketServer extends EventEmitter {
	constructor() {
		super();
		this.real = new RealServer({ noServer: true, maxPayload: MAX_PAYLOAD });
		current = this;
		setImmediate(() => this.emit("listening"));
	}

	accept(ws) {
		// 上游没有监听 error，一个畸形数据帧就会让整个进程退出
		ws.on("error", () => ws.terminate());

		// 同理，上游处理消息时抛出的异常只应影响这一条消息
		const on = ws.on;
		ws.on = function (event, listener) {
			if (event !== "message") return on.call(this, event, listener);
			return on.call(this, event, (...args) => {
				try {
					if (isMalformed(args[0].toString())) return;
					listener(...args);
				} catch (error) {
					console.error("联机消息处理失败:", error?.message);
				}
			});
		};

		// 上游按 IP 封禁。反向代理后面所有玩家的 IP 都一样，封一个等于封全部，
		// 所以给每个连接一个随机标识，同时也不会接触到玩家的真实 IP。
		this.emit("connection", ws, { socket: { remoteAddress: randomUUID() } });
	}

	close(callback) {
		if (current === this) current = undefined;
		this.real.close(callback);
	}
}
