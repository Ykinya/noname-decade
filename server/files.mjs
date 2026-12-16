/**
 * 文件层：内置游戏文件（只读）+ 数据目录（覆盖层）。
 * 读取时数据目录优先；写入和删除只发生在数据目录，升级镜像不会丢用户文件。
 */
import fs from "node:fs/promises";
import path from "node:path";

export class PathError extends Error {}

export class Files {
	constructor({ publicDir, dataDir }) {
		this.publicDir = path.resolve(publicDir);
		this.dataDir = path.resolve(dataDir);
	}

	/** 把客户端给的相对路径规范成安全的相对路径 */
	normalize(input) {
		if (typeof input !== "string" || input.includes("\0")) throw new PathError("无效路径");
		const parts = [];
		for (const part of input.replaceAll("\\", "/").split("/")) {
			if (part === "" || part === ".") continue;
			if (part === "..") {
				if (!parts.length) throw new PathError("只能访问游戏目录下的资源");
				parts.pop();
			} else {
				// Windows 盘符、NTFS 备用数据流
				if (part.includes(":")) throw new PathError("无效路径");
				parts.push(part);
			}
		}
		return parts.join("/");
	}

	async #stat(file) {
		try {
			return await fs.stat(file);
		} catch {
			return null;
		}
	}

	/** @returns {Promise<{file: string, stat: import("node:fs").Stats, overlay: boolean} | null>} */
	async find(relative) {
		for (const overlay of [true, false]) {
			const file = path.join(overlay ? this.dataDir : this.publicDir, relative);
			const stat = await this.#stat(file);
			if (stat) return { file, stat, overlay };
		}
		return null;
	}

	async type(input) {
		const found = await this.find(this.normalize(input));
		if (!found) return {};
		return found.stat.isDirectory() ? "directory" : "file";
	}

	async read(input) {
		const found = await this.find(this.normalize(input));
		if (!found) throw new Error("ENOENT: 文件不存在");
		if (!found.stat.isFile()) throw new Error("不是文件");
		return fs.readFile(found.file);
	}

	async list(input) {
		const relative = this.normalize(input);
		const folders = new Set();
		const files = new Set();
		let exists = false;
		for (const root of [this.publicDir, this.dataDir]) {
			const dir = path.join(root, relative);
			const stat = await this.#stat(dir);
			if (!stat) continue;
			if (!stat.isDirectory()) throw new Error("路径不是文件夹");
			exists = true;
			for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
				// 与上游一致：隐藏点开头和下划线开头的条目
				if (/^[._]/.test(entry.name)) continue;
				const isDir = entry.isSymbolicLink() ? (await this.#stat(path.join(dir, entry.name)))?.isDirectory() : entry.isDirectory();
				(isDir ? folders : files).add(entry.name);
			}
		}
		if (!exists) throw new Error("ENOENT: 文件夹不存在");
		return { folders: [...folders], files: [...files] };
	}

	#writable(input) {
		const relative = this.normalize(input);
		if (!relative) throw new PathError("不能修改根目录");
		return path.join(this.dataDir, relative);
	}

	async write(input, data) {
		const file = this.#writable(input);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, data);
	}

	async createDir(input) {
		const relative = this.normalize(input);
		if (relative) await fs.mkdir(path.join(this.dataDir, relative), { recursive: true });
	}

	async remove(input, expectDirectory) {
		const file = this.#writable(input);
		const stat = await this.#stat(file);
		if (!stat) {
			if (await this.find(this.normalize(input))) throw new Error("EPERM: 镜像内置文件不能删除");
			throw new Error("ENOENT: 路径不存在");
		}
		if (stat.isDirectory() !== expectDirectory) throw new Error(expectDirectory ? "不是文件夹" : "不能删除文件夹");
		await fs.rm(file, { recursive: expectDirectory });
	}
}
