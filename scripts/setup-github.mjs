/**
 * 一次性配置：创建 GitHub 仓库、上传代码并触发首次构建。
 * 镜像默认发布到 ghcr.io；加 --dockerhub 或 --docker-file 时同时配置 Docker Hub。
 * 令牌只在本机输入，不回显，不写入任何文件；Docker Hub 令牌加密后存为仓库 Secret。
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import sodium from "libsodium-wrappers";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPLOAD = [".github", "client", "scripts", "server", "test", ".dockerignore", ".gitattributes", ".gitignore", "Dockerfile", "LICENSE", "README.md", "docker-compose.yml", "package-lock.json", "package.json", "versions.json"];
const SKIP = new Set(["test/output"]);

function ask(question, fallback = "") {
	return new Promise(resolve => {
		const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
		rl.question(question, answer => {
			rl.close();
			resolve(answer.trim() || fallback);
		});
	});
}

/** 直接读原始按键，完全不回显 */
function askHidden(question) {
	if (!process.stdin.isTTY) throw new Error("请在终端窗口里运行");
	return new Promise((resolve, reject) => {
		const { stdin, stdout } = process;
		let value = "";
		const finish = done => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			stdout.write("\n");
			done();
		};
		const onData = chunk => {
			// 去掉终端粘贴时附带的控制序列
			for (const char of chunk.toString("utf8").replace(/\x1b\[[0-9;]*[~A-Za-z]/g, "")) {
				if (char === "\r" || char === "\n") return finish(() => resolve(value.trim()));
				if (char === "\x03") return finish(() => reject(new Error("已取消")));
				if (char === "\b" || char === "\x7f") value = value.slice(0, -1);
				else if (char >= " ") value += char;
			}
		};
		stdout.write(question);
		stdin.setRawMode(true);
		stdin.resume();
		stdin.on("data", onData);
	});
}
/** 从命令行指定的文本文件里按格式找出令牌，只在本机内存中使用；没指定文件就手动输入 */
async function readToken(option, pattern, question) {
	const index = process.argv.indexOf(option);
	if (index === -1) return askHidden(question);
	const file = process.argv[index + 1];
	if (process.argv.includes("--wait")) await ask(`按回车，从 ${file} 读取令牌: `);
	const found = (await readFile(file, "utf8")).replaceAll("\0", "").match(pattern);
	if (found) {
		console.log(`${question}已从 ${file} 读取`);
		return found[0];
	}
	console.log(`${file} 里没有识别出令牌，请手动输入`);
	return askHidden(question);
}

let token;
async function github(method, url, body, allow = []) {
	const response = await fetch(`https://api.github.com${url}`, {
		method,
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"User-Agent": "noname-decade-docker",
			"X-GitHub-Api-Version": "2022-11-28",
		},
		body: body && JSON.stringify(body),
	});
	if (allow.includes(response.status)) return null;
	const data = await response.json().catch(() => ({}));
	if (response.status === 403 && /not accessible by personal access token/i.test(data.message)) {
		throw new Error("GitHub 令牌权限不足。细粒度令牌需要对该仓库有 Contents、Workflows、Actions 的读写权限，配置 Docker Hub 还需要 Secrets 和 Variables；经典令牌需要 repo 和 workflow");
	}
	if (!response.ok) throw new Error(`GitHub ${method} ${url}: HTTP ${response.status} ${data.message ?? ""}`);
	return data;
}

async function collect(relative) {
	if (SKIP.has(relative)) return [];
	const full = path.join(root, relative);
	const entries = await readdir(full, { withFileTypes: true }).catch(error => {
		if (error.code === "ENOTDIR") return null;
		throw error;
	});
	if (!entries) return [relative];
	return (await Promise.all(entries.map(entry => collect(`${relative}/${entry.name}`)))).flat();
}

/** --yes：用默认仓库名，直接提交到已有仓库，不再提问 */
const yes = process.argv.includes("--yes");

async function main() {
	const useHub = process.argv.includes("--dockerhub") || process.argv.includes("--docker-file");
	console.log("需要的令牌（输入时不显示）：");
	console.log("  GitHub:     https://github.com/settings/tokens/new?scopes=repo,workflow&description=noname-decade");
	if (useHub) console.log("  Docker Hub: https://app.docker.com/settings/personal-access-tokens （权限选 Read & Write）\n");

	token = await readToken("--github-file", /\b(?:github_pat_|gh[po]_)\w{20,}/, "GitHub 令牌: ");
	const user = await github("GET", "/user");
	console.log(`  已登录 GitHub: ${user.login}`);

	let hubUser, hubToken;
	if (useHub) {
		// 先确认 GitHub 令牌能改仓库设置，免得填完 Docker Hub 信息才报错
		for (const kind of ["secrets", "variables"]) await github("GET", `/repos/${user.login}/noname-decade/actions/${kind}`, undefined, [404]);
		hubUser = (await ask("Docker Hub 用户名: ")).toLowerCase();
		hubToken = await readToken("--docker-file", /\bdckr_(?:pat|oat)_[\w-]{20,}/, "Docker Hub 令牌: ");
		const hub = await fetch("https://hub.docker.com/v2/auth/token", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ identifier: hubUser, secret: hubToken }),
		});
		if (!hub.ok) throw new Error(`Docker Hub 登录失败: HTTP ${hub.status}`);
		const scope = await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${hubUser}/noname-decade:pull,push`, {
			headers: { Authorization: `Basic ${Buffer.from(`${hubUser}:${hubToken}`).toString("base64")}` },
		}).then(r => r.json()).catch(() => ({}));
		const access = scope.token ? JSON.parse(Buffer.from(scope.token.split(".")[1], "base64url").toString()).access ?? [] : [];
		if (!access.some(item => item.actions?.includes("push"))) throw new Error("这个 Docker Hub 令牌没有写入权限，请新建一个 Read & Write 权限的令牌");
		console.log("  Docker Hub 验证通过，有写入权限");
	}

	const name = yes ? "noname-decade" : await ask("仓库名 [noname-decade]: ", "noname-decade");
	const repo = `/repos/${user.login}/${name}`;
	let info = await github("GET", repo, undefined, [404]);
	if (info) {
		const answer = yes ? "y" : await ask(`仓库 ${info.full_name} 已存在，把代码提交进去？(y/N): `);
		if (answer.toLowerCase() !== "y") return console.log("已取消");
	} else {
		const answer = await ask("仓库公开还是私有？(public/private) [public]: ", "public");
		info = await github("POST", "/user/repos", {
			name,
			private: answer.toLowerCase().startsWith("pri"),
			auto_init: true,
			description: "无名杀 + 联机服务端 + 十周年UI，自动跟随上游构建 Docker 镜像",
		});
		console.log(`  已创建 ${info.html_url}`);
	}

	// 先写凭据再上传代码，这样上传触发的首次构建就能用上
	if (useHub) {
		await sodium.ready;
		const key = await github("GET", `${repo}/actions/secrets/public-key`);
		const sealed = sodium.crypto_box_seal(sodium.from_string(hubToken), sodium.from_base64(key.key, sodium.base64_variants.ORIGINAL));
		await github("PUT", `${repo}/actions/secrets/DOCKERHUB_TOKEN`, {
			encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL),
			key_id: key.key_id,
		});
		for (const [variable, value] of [["DOCKERHUB_USERNAME", hubUser]]) {
			const body = { name: variable, value };
			const exists = await github("GET", `${repo}/actions/variables/${variable}`, undefined, [404]);
			await github(exists ? "PATCH" : "POST", `${repo}/actions/variables${exists ? `/${variable}` : ""}`, body);
		}
		console.log("  构建凭据已写入仓库设置");
	}

	const branch = info.default_branch || "main";
	let ref;
	for (let i = 0; !ref && i < 10; i++) {
		ref = await github("GET", `${repo}/git/ref/heads/${branch}`, undefined, [404, 409]);
		if (!ref) await new Promise(resolve => setTimeout(resolve, 1000));
	}
	if (!ref) throw new Error("仓库还没有初始化，请稍后重试");
	const parent = await github("GET", `${repo}/git/commits/${ref.object.sha}`);
	// 版本文件由自动构建维护，已存在时不用本机的旧版本覆盖
	const keepVersions = await github("GET", `${repo}/contents/versions.json`, undefined, [404]);
	const files = (await Promise.all(UPLOAD.map(collect))).flat().filter(file => !(keepVersions && file === "versions.json"));
	const tree = [];
	for (const file of files) {
		const blob = await github("POST", `${repo}/git/blobs`, { content: (await readFile(path.join(root, file))).toString("base64"), encoding: "base64" });
		tree.push({ path: file, mode: "100644", type: "blob", sha: blob.sha });
	}
	const { sha } = await github("POST", `${repo}/git/trees`, { base_tree: parent.tree.sha, tree });
	if (sha === parent.tree.sha) {
		if (!useHub) return console.log("代码没有变化");
		await github("POST", `${repo}/actions/workflows/build.yml/dispatches`, { ref: branch });
		return console.log(`\n代码没有变化，已重新触发构建：${info.html_url}/actions`);
	}
	const commit = await github("POST", `${repo}/git/commits`, { message: process.argv.includes("--skip-ci") ? "关闭定时构建 [skip ci]" : "整合无名杀、联机服务端与十周年UI", tree: sha, parents: [ref.object.sha] });
	await github("PATCH", `${repo}/git/refs/heads/${branch}`, { sha: commit.sha });

	if (process.argv.includes("--skip-ci")) return console.log("\n已提交，不触发构建");
	console.log(`\n已提交 ${files.length} 个文件，构建已开始：${info.html_url}/actions`);
	console.log(`构建完成后运行：docker run -d --name noname -p 8080:8080 ghcr.io/${info.full_name.toLowerCase()}:latest`);
}

main().catch(async error => {
	console.error(`\n失败：${error.message}`);
	// 只记录报错文字，不含任何令牌，方便排查
	await writeFile(path.join(root, "setup-error.log"), `${new Date().toISOString()} ${error.message}\n`).catch(() => {});
	process.exitCode = 1;
});
