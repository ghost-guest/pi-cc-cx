import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { arch, homedir, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	type Context,
	createAssistantMessageEventStream,
	type ImageContent,
	type Message,
	type Model,
	parseStreamingJson,
	type SimpleStreamOptions,
	type StopReason,
	type TextContent,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";

type AuthKind = "api-key" | "bearer";

interface ClaudeConfig {
	baseUrl: string;
	apiKey: string;
	authKind: AuthKind;
	models: string[];
	currentModel?: string;
}

interface CodexConfig {
	baseUrl: string;
	apiKey: string;
	api: "pi-cc-cx-codex-responses" | "openai-completions";
	model: string;
}

type EmulatedClient = "claude" | "codex";

interface ModelsJsonConfig {
	providers?: Record<string, ModelsJsonProviderConfig>;
}

interface ModelsJsonProviderConfig {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	authHeader?: boolean;
	headers?: Record<string, string>;
	models?: ModelsJsonModelConfig[];
	emulateClient?: EmulatedClient | "auto" | "off";
	clientEmulator?: EmulatedClient | "auto" | "off";
	authKind?: AuthKind;
	emulateAuthKind?: AuthKind;
}

interface ModelsJsonModelConfig {
	id?: string;
	name?: string;
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: Record<string, string | null>;
	input?: ("text" | "image")[];
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: unknown;
	emulateClient?: EmulatedClient | "auto" | "off";
	clientEmulator?: EmulatedClient | "auto" | "off";
	authKind?: AuthKind;
	emulateAuthKind?: AuthKind;
}

interface LoadedModelsJsonConfig {
	path: string;
	config: ModelsJsonConfig;
}

interface RegisteredModelEmulator {
	providerName: string;
	kind: EmulatedClient;
	sourceProvider: string;
	modelIds: string[];
}

interface SseEvent {
	event: string;
	data: string;
}

interface StreamBlockBase {
	index: number;
}

type StreamBlock =
	| (TextContent & StreamBlockBase)
	| (ThinkingContent & StreamBlockBase)
	| (ToolCall & StreamBlockBase & { partialJson: string });

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const TEXT_INPUT = ["text"] as ("text" | "image")[];
const TEXT_IMAGE_INPUT = ["text", "image"] as ("text" | "image")[];
const CURRENT_CLAUDE_MODEL_ID = "current";
const DEFAULT_CLAUDE_OPUS_MODEL = "claude-opus-4-8";
const DEFAULT_CLAUDE_SONNET_MODEL = "claude-sonnet-4-6";
const DEFAULT_CLAUDE_HAIKU_MODEL = "claude-haiku-4-5-20251001";
const CONTEXT_1M_BETA = "context-1m-2025-08-07";
const CLAUDE_CODE_BETAS = [
	"claude-code-20250219",
	CONTEXT_1M_BETA,
	"interleaved-thinking-2025-05-14",
	"effort-2025-11-24",
];
const DEFAULT_CLAUDE_CODE_VERSION = "2.1.139";
const DEFAULT_ANTHROPIC_SDK_VERSION = "0.91.1";
const DEFAULT_CODEX_CLI_VERSION = "0.137.0";
const DEFAULT_CODEX_CLIENT_NAME = "codex_exec";
const CODEX_BETA_FEATURES = "terminal_resize_reflow";

// 加载阶段的诊断信息：扩展启动时没有 ctx，缓存到模块状态，等首个 session_start 再 notify。
const loadDiagnostics: { claude?: string; codex?: string; modelsJson?: string } = {};

// 中转网关上下文溢出文案归一化模式。pi 只识别少数标准文案才会触发自动 compact 重试，
// 这里把常见几类映射成 "context_length_exceeded"。负向列表避免误把限流/配额当成溢出。
const CLAUDE_OVERFLOW_PATTERNS = [
	/prompt is too long/i,
	/input length .{0,40}exceeds? .{0,40}(context|token)/i,
	/exceeds? .{0,40}(context|token) (length|window|limit)/i,
	/context (length|window) exceeded/i,
	/maximum context length/i,
	/too many input tokens/i,
	/token limit exceeded/i,
	/上下文.{0,4}(过长|超出|超过)/,
	/超出.{0,4}(上下文|长度限制)/,
];
const CLAUDE_OVERFLOW_NEGATIVE_PATTERNS = [
	/rate limit/i,
	/too many requests/i,
	/quota/i,
	/insufficient (balance|credit|funds|quota)/i,
	/payment required/i,
];

/**
 * 安全读取 JSON 对象：文件不存在、解析失败、根节点非对象都返回 undefined。
 *
 * pi-cc-cx 用「写临时文件 + rename」做原子写入，但用户也可能手动编辑配置文件，
 * 遇到非法 JSON 时扩展应当静默退化而不是整体崩。
 */
function readJsonObject(filePath: string): Record<string, unknown> | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringContent(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function boolValue(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

function stringRecordValue(value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined;
	const result: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		const stringItem = stringContent(item);
		if (stringItem !== undefined) result[key] = stringItem;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function readPackageVersion(packageName: string, fallback: string): string {
	const packagePathParts = packageName.split("/");
	const candidates = [
		join(homedir(), "AppData", "Roaming", "npm", "node_modules", ...packagePathParts, "package.json"),
		join(homedir(), ".pi", "agent", "npm", "node_modules", ...packagePathParts, "package.json"),
		join(process.cwd(), "node_modules", ...packagePathParts, "package.json"),
	];
	for (const candidate of candidates) {
		const version = stringValue(readJsonObject(candidate)?.version);
		if (version) return version;
	}
	return fallback;
}

function mappedArch(): string {
	const value = arch();
	if (value === "x64") return "x86_64";
	if (value === "arm64") return "aarch64";
	return value || "unknown";
}

function mappedPlatformName(): string {
	const value = platform();
	if (value === "win32") return "Windows";
	if (value === "darwin") return "macOS";
	if (value === "linux") return "Linux";
	return value || "Unknown";
}

function mappedStainlessOs(): string {
	const value = platform();
	if (value === "win32") return "Windows";
	if (value === "darwin") return "MacOS";
	if (value === "linux") return "Linux";
	return "Unknown";
}

function claudeCodeVersion(): string {
	return readPackageVersion("@anthropic-ai/claude-code", DEFAULT_CLAUDE_CODE_VERSION);
}

function anthropicSdkVersion(): string {
	return readPackageVersion("@anthropic-ai/sdk", DEFAULT_ANTHROPIC_SDK_VERSION);
}

function codexCliVersion(): string {
	return readPackageVersion("@openai/codex", DEFAULT_CODEX_CLI_VERSION);
}

function codexClientName(): string {
	return stringValue(process.env.PI_CODEX_CLIENT_NAME) ?? DEFAULT_CODEX_CLIENT_NAME;
}

function claudeCodeUserAgent(): string {
	return `claude-cli/${claudeCodeVersion()} (external, cli)`;
}

function codexCliUserAgent(): string {
	const clientName = codexClientName();
	const version = codexCliVersion();
	const osPart = platform() === "win32" ? `Windows ${release()}` : `${mappedPlatformName()} ${release()}`;
	return `${clientName}/${version} (${osPart}; ${mappedArch()}) WindowsTerminal (${clientName}; ${version})`;
}

function formatUuid(bytes: Uint8Array): string {
	const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function codexUuidV7(): string {
	const bytes = randomBytes(16);
	const timestamp = BigInt(Date.now());
	bytes[0] = Number((timestamp >> 40n) & 0xffn);
	bytes[1] = Number((timestamp >> 32n) & 0xffn);
	bytes[2] = Number((timestamp >> 24n) & 0xffn);
	bytes[3] = Number((timestamp >> 16n) & 0xffn);
	bytes[4] = Number((timestamp >> 8n) & 0xffn);
	bytes[5] = Number(timestamp & 0xffn);
	bytes[6] = (bytes[6] & 0x0f) | 0x70;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	return formatUuid(bytes);
}

function stableUuidV4(seed: string): string {
	const bytes = Buffer.from(createHash("sha256").update(seed).digest()).subarray(0, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	return formatUuid(bytes);
}

function codexInstallationId(): string {
	return stringValue(process.env.PI_CODEX_INSTALLATION_ID) ?? stableUuidV4(`${homedir()}:codex-installation`);
}

function buildCodexTerminalHeaders(sessionId: string): Record<string, string> {
	const turnId = codexUuidV7();
	return {
		"x-codex-beta-features": CODEX_BETA_FEATURES,
		"x-codex-turn-metadata": JSON.stringify({
			session_id: sessionId,
			thread_id: sessionId,
			thread_source: "user",
			turn_id: turnId,
			sandbox: stringValue(process.env.PI_CODEX_SANDBOX) ?? "none",
			turn_started_at_unix_ms: Date.now(),
			request_kind: "turn",
			window_id: `${sessionId}:0`,
		}),
		"x-codex-window-id": `${sessionId}:0`,
		"x-client-request-id": sessionId,
		"session-id": sessionId,
		"thread-id": sessionId,
		originator: codexClientName(),
		"user-agent": codexCliUserAgent(),
	};
}

function stripJsonComments(source: string): string {
	let out = "";
	let inString = false;
	let quote = "";
	let escape = false;
	for (let i = 0; i < source.length; i++) {
		const c = source[i];
		const n = source[i + 1];
		if (inString) {
			out += c;
			if (escape) escape = false;
			else if (c === "\\") escape = true;
			else if (c === quote) inString = false;
			continue;
		}
		if (c === '"' || c === "'") {
			inString = true;
			quote = c;
			out += c;
			continue;
		}
		if (c === "/" && n === "/") {
			while (i < source.length && source[i] !== "\n") i++;
			out += "\n";
			continue;
		}
		if (c === "/" && n === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
			i++;
			continue;
		}
		out += c;
	}
	return out;
}

function piLiteralConfigValue(value: string): string {
	// pi treats bare ALL_CAPS values in registerProvider apiKey as legacy env-var references.
	// Local Claude settings can legitimately use the literal sentinel "PROXY_MANAGED";
	// route those literals through command resolution so the exact bytes are preserved.
	if (!/^[A-Z_][A-Z0-9_]*$/.test(value)) return value;
	const encoded = Buffer.from(value, "utf8").toString("base64");
	return `!node -e "process.stdout.write(Buffer.from('${encoded}','base64').toString('utf8'))"`;
}

function splitModelList(value: unknown): string[] {
	if (typeof value !== "string") return [];
	return value
		.split(/[,\s]+/)
		.map((model) => model.trim())
		.filter((model) => model.length > 0);
}

function uniqueStrings(values: string[]): string[] {
	return Array.from(new Set(values));
}

// ============================================================
// 数据提取层（纯函数）
//
// 把"从 env / settings_config 对象提取 Claude/Codex 配置"剥离成纯函数，
// 让两条数据源共享同一套提取逻辑：
//   - live-file 路径：读 ~/.claude/settings.json / ~/.codex/* → 进对应纯函数
//   - SQLite 路径：读 ~/.pi-cc-cx/pi-cc-cx.db 的 settings_config JSON → 进同一套纯函数
// ============================================================

type ExtractResult<T> = { ok: true; config: T } | { ok: false; error: string };

function currentClaudeModelFromEnv(env: Record<string, unknown>): string | undefined {
	return (
		stringValue(env.ANTHROPIC_MODEL) ??
		stringValue(env.ANTHROPIC_DEFAULT_SONNET_MODEL) ??
		stringValue(env.ANTHROPIC_DEFAULT_OPUS_MODEL) ??
		stringValue(env.ANTHROPIC_DEFAULT_HAIKU_MODEL)
	);
}

function claudeModelSuffix(model: string): string {
	return model.match(/\[[^\]]+\]\s*$/)?.[0].trim() ?? "";
}

function stripClaudeModelSuffix(model: string): string {
	return model.replace(/\[[^\]]+\]\s*$/, "").trim();
}

function withClaudeModelSuffix(model: string, suffix: string): string {
	if (!suffix) return model;
	return `${stripClaudeModelSuffix(model)}${suffix}`;
}

function resolveClaudeSettingsModel(settingsModel: unknown, env: Record<string, unknown>): string | undefined {
	const model = stringValue(settingsModel);
	if (!model) return undefined;

	const suffix = claudeModelSuffix(model);
	const baseModel = stripClaudeModelSuffix(model);
	const normalized = baseModel.toLowerCase();
	if (normalized === "opus" || normalized === "best") {
		return withClaudeModelSuffix(stringValue(env.ANTHROPIC_DEFAULT_OPUS_MODEL) ?? DEFAULT_CLAUDE_OPUS_MODEL, suffix);
	}
	if (normalized === "sonnet") {
		return withClaudeModelSuffix(stringValue(env.ANTHROPIC_DEFAULT_SONNET_MODEL) ?? DEFAULT_CLAUDE_SONNET_MODEL, suffix);
	}
	if (normalized === "haiku") {
		return withClaudeModelSuffix(stringValue(env.ANTHROPIC_DEFAULT_HAIKU_MODEL) ?? DEFAULT_CLAUDE_HAIKU_MODEL, suffix);
	}
	return model;
}

function currentClaudeModelFromSettings(settings: Record<string, unknown>, env: Record<string, unknown>): string | undefined {
	return currentClaudeModelFromEnv(env) ?? resolveClaudeSettingsModel(settings.model, env);
}

function extractClaudeFromSettings(settings: Record<string, unknown>, env: Record<string, unknown>): ExtractResult<ClaudeConfig> {
	const baseUrl = stringValue(env.ANTHROPIC_BASE_URL);
	const authToken = stringValue(env.ANTHROPIC_AUTH_TOKEN);
	const apiKey = stringValue(env.ANTHROPIC_API_KEY);
	if (!baseUrl) return { ok: false, error: "env.ANTHROPIC_BASE_URL missing" };
	if (!authToken && !apiKey) {
		return { ok: false, error: "neither env.ANTHROPIC_AUTH_TOKEN nor env.ANTHROPIC_API_KEY is set" };
	}

	const currentModel = currentClaudeModelFromSettings(settings, env);
	return {
		ok: true,
		config: {
			baseUrl,
			apiKey: (authToken ?? apiKey) as string,
			authKind: authToken ? "bearer" : "api-key",
			currentModel,
			models: uniqueStrings([
				CURRENT_CLAUDE_MODEL_ID,
				...(currentModel ? [currentModel] : []),
				...splitModelList(env.PI_CC_CX_CLAUDE_MODELS),
			]),
		},
	};
}

function extractCodexFromConfigText(apiKey: string, configText: string): ExtractResult<CodexConfig> {
	const toml = parseCodexConfigToml(configText);
	// pi-cc-cx 的格式：顶层 `model_provider = "<id>"` 指向 `[model_providers.<id>]` section。
	// 优先按 section 取 base_url / wire_api，回退到顶层（兼容用户手写的扁平 config）。
	const activeProviderId = toml.top.model_provider;
	const section = activeProviderId
		? toml.sections[`model_providers.${activeProviderId}`]
		: undefined;
	const baseUrl = section?.base_url ?? toml.top.base_url;
	const wireApi = section?.wire_api ?? toml.top.wire_api;
	const model = toml.top.model;

	if (!baseUrl) {
		return {
			ok: false,
			error: activeProviderId
				? `[model_providers.${activeProviderId}].base_url missing`
				: "top-level base_url missing",
		};
	}
	if (!model) {
		return { ok: false, error: "top-level 'model' missing" };
	}

	return {
		ok: true,
		config: {
			baseUrl,
			apiKey,
			api: wireApi === "chat" ? "openai-completions" : "pi-cc-cx-codex-responses",
			model,
		},
	};
}

function loadClaudeConfig(): ClaudeConfig | undefined {
	const settingsPath = join(homedir(), ".claude", "settings.json");
	if (!existsSync(settingsPath)) {
		loadDiagnostics.claude = `Claude: ~/.claude/settings.json not found, skip provider registration`;
		return undefined;
	}
	const settings = readJsonObject(settingsPath);
	if (!settings) {
		loadDiagnostics.claude = `Claude: ~/.claude/settings.json is unreadable or not a JSON object`;
		return undefined;
	}
	const env = isRecord(settings.env) ? settings.env : undefined;
	if (!env) {
		loadDiagnostics.claude = `Claude: ~/.claude/settings.json missing 'env' object`;
		return undefined;
	}
	const result = extractClaudeFromSettings(settings, env);
	if (!result.ok) {
		loadDiagnostics.claude = `Claude: ${result.error}`;
		return undefined;
	}
	return result.config;
}

/**
 * 极简 section-aware TOML 解析器，专为 pi-cc-cx 写出来的 ~/.codex/config.toml 设计。
 *
 * 仅覆盖 pi-cc-cx 实际产物的语法子集：
 *   - key = "value" / 'value'（含基本反斜杠转义）
 *   - key = true|false|number（按字符串保留）
 *   - [section.subsection] 形式的多段 section header
 *   - # 行注释
 *
 * 故意不实现数组、内联表、多行字符串——pi-cc-cx 的 codex provider 写入里不会出现这些。
 */
function parseCodexConfigToml(text: string): {
	top: Record<string, string>;
	sections: Record<string, Record<string, string>>;
} {
	const top: Record<string, string> = {};
	const sections: Record<string, Record<string, string>> = {};
	let currentSection: string | undefined;

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.replace(/^\uFEFF/, "").trim();
		if (!line || line.startsWith("#")) continue;

		const sectionMatch = line.match(/^\[([^\]]+)\]\s*(#.*)?$/);
		if (sectionMatch) {
			currentSection = sectionMatch[1].trim();
			if (!sections[currentSection]) sections[currentSection] = {};
			continue;
		}

		const kvMatch = line.match(/^([A-Za-z0-9_\-.]+)\s*=\s*(.+?)\s*(#.*)?$/);
		if (!kvMatch) continue;
		const key = kvMatch[1].trim();
		const value = parseCodexTomlScalar(kvMatch[2].trim());
		if (value === undefined) continue;

		if (currentSection) sections[currentSection][key] = value;
		else top[key] = value;
	}

	return { top, sections };
}

function parseCodexTomlScalar(raw: string): string | undefined {
	if (raw.length === 0) return undefined;
	const first = raw[0];
	if (first === '"') {
		// 双引号字符串支持基本反斜杠转义。
		let result = "";
		let escaped = false;
		for (let i = 1; i < raw.length; i += 1) {
			const ch = raw[i];
			if (escaped) {
				if (ch === "n") result += "\n";
				else if (ch === "t") result += "\t";
				else if (ch === "r") result += "\r";
				else result += ch;
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === '"') return result;
			result += ch;
		}
		return undefined;
	}
	if (first === "'") {
		// 单引号字面量字符串（TOML literal string）。
		const endIndex = raw.indexOf("'", 1);
		if (endIndex < 0) return undefined;
		return raw.slice(1, endIndex);
	}
	// 裸值：true/false/number，按原文返回即可。
	return raw;
}

function loadCodexConfig(): CodexConfig | undefined {
	const authPath = join(homedir(), ".codex", "auth.json");
	const configPath = join(homedir(), ".codex", "config.toml");

	if (!existsSync(authPath)) {
		loadDiagnostics.codex = `Codex: ~/.codex/auth.json not found, skip provider registration`;
		return undefined;
	}
	const auth = readJsonObject(authPath);
	const apiKey = stringValue(auth?.OPENAI_API_KEY);
	if (!apiKey) {
		loadDiagnostics.codex = `Codex: ~/.codex/auth.json missing OPENAI_API_KEY`;
		return undefined;
	}
	if (!existsSync(configPath)) {
		loadDiagnostics.codex = `Codex: ~/.codex/config.toml not found`;
		return undefined;
	}

	let configText: string;
	try {
		configText = readFileSync(configPath, "utf8");
	} catch (error) {
		loadDiagnostics.codex = `Codex: cannot read config.toml: ${(error as Error).message}`;
		return undefined;
	}

	const result = extractCodexFromConfigText(apiKey, configText);
	if (!result.ok) {
		loadDiagnostics.codex = `Codex: ${result.error} in config.toml`;
		return undefined;
	}
	return result.config;
}

function endpointForAnthropicMessages(baseUrl: string): string {
	// Anthropic 与多数中转都通过 `anthropic-beta` header 协商 beta 特性，不需要 `?beta=true` query；
	// 部分网关甚至会因为这个参数把 URL 误判成非法。
	const trimmed = baseUrl.replace(/\/+$/, "");
	if (/\/v\d+\/messages$/.test(trimmed)) return trimmed;
	if (/\/v\d+$/.test(trimmed)) return `${trimmed}/messages`;
	return `${trimmed}/v1/messages`;
}

/**
 * 是否为支持 1M 上下文 + Claude Code beta 的模型。
 *
 * 数据来源：@earendil-works/pi-ai 的 models.generated.js 中 contextWindow=1000000 的 anthropic-messages 条目。
 * 当前只有 4-6+ 系列；4-5 及更早仍是 200K，不要在 4-5 上开 1M beta 否则会被网关拒掉。
 * 允许带版本/日期后缀（如 "claude-opus-4-7-20251201" / "claude-opus-4-6-v1"）。
 */
function supportsOneMillionContext(modelId: string): boolean {
	const normalized = modelId.toLowerCase().replace(/\./g, "-");
	const opusMatch = normalized.match(/(?:^|[^a-z])claude-opus-4-(\d+)(?:\D|$)/);
	if (opusMatch && Number(opusMatch[1]) >= 6) return true;
	const sonnetMatch = normalized.match(/(?:^|[^a-z])claude-sonnet-4-(\d+)(?:\D|$)/);
	return Boolean(sonnetMatch && Number(sonnetMatch[1]) >= 6);
}

function anthropicBetaHeader(modelId: string, _reasoning: SimpleStreamOptions["reasoning"]): string | undefined {
	if (!supportsOneMillionContext(modelId)) return undefined;
	// Claude Code 账号/中转需要 CLI 兼容 beta 和 x-app/session 头；reasoning off 时只是不发 thinking payload。
	return CLAUDE_CODE_BETAS.join(",");
}

function claudeContextWindow(modelId: string): number {
	return supportsOneMillionContext(modelId) ? 1000000 : 200000;
}

function isCurrentClaudeModel(modelId: string): boolean {
	return modelId === CURRENT_CLAUDE_MODEL_ID;
}

function resolveRuntimeClaudeModel(model: Model<Api>, liveConfig?: ClaudeConfig): Model<Api> {
	if (!isCurrentClaudeModel(model.id)) {
		return model;
	}
	if (!liveConfig?.currentModel) {
		throw new Error("client-emulator Claude current model is not set in ~/.claude/settings.json");
	}
	const currentModel = liveConfig.currentModel;
	return {
		...model,
		id: currentModel,
		name: `client-emulator Claude (${currentModel})`,
		baseUrl: liveConfig.baseUrl,
		contextWindow: claudeContextWindow(currentModel),
		thinkingLevelMap: supportsOneMillionContext(currentModel) ? { xhigh: "xhigh" } : undefined,
	};
}

function resolveClaudeRequestModel(modelId: string): string {
	return modelId;
}

function sanitizeText(text: string): string {
	return text.replace(/[\uD800-\uDFFF]/g, "\uFFFD");
}

function convertContentBlocks(content: (TextContent | ImageContent)[]): string | Record<string, unknown>[] {
	if (!content.some((block) => block.type === "image")) {
		return sanitizeText(content.map((block) => (block.type === "text" ? block.text : "")).join("\n"));
	}

	return content.map((block) => {
		if (block.type === "text") {
			return { type: "text", text: sanitizeText(block.text) };
		}
		return {
			type: "image",
			source: {
				type: "base64",
				media_type: block.mimeType,
				data: block.data,
			},
		};
	});
}

function convertUserTextContent(text: string): Record<string, unknown>[] {
	return [{ type: "text", text: sanitizeText(text) }];
}

function convertUserContent(content: string | (TextContent | ImageContent)[]): Record<string, unknown>[] {
	if (typeof content === "string") return convertUserTextContent(content);
	return content.map((block) => {
		if (block.type === "text") {
			return { type: "text", text: sanitizeText(block.text) };
		}
		return {
			type: "image",
			source: {
				type: "base64",
				media_type: block.mimeType,
				data: block.data,
			},
		};
	});
}

function convertMessages(messages: Message[]): Record<string, unknown>[] {
	const converted: Record<string, unknown>[] = [];

	// 跟踪已有的 tool_use，用于检测缺失的 tool_result
	const pendingToolUseIds = new Set<string>();

	// 第一遍扫描：预先收集 toolCall / toolResult 的 id，用于过滤上游扩展
	// 裁剪后留下的孤儿 tool_use 或孤儿 tool_result。
	const askedToolCallIds = new Set<string>();
	const answeredToolCallIds = new Set<string>();
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") askedToolCallIds.add(block.id);
			}
		} else if (message.role === "toolResult") {
			answeredToolCallIds.add(message.toolCallId);
		}
	}

	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index];
		if (message.role === "user") {
			const content = convertUserContent(message.content);
			if (content.length > 0) {
				converted.push({ role: "user", content });
			}
			continue;
		}

		if (message.role === "assistant") {
			const content: Record<string, unknown>[] = [];
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim().length > 0) {
					content.push({ type: "text", text: sanitizeText(block.text) });
				} else if (block.type === "thinking" && block.thinking.trim().length > 0) {
					const thinkingBlock: Record<string, unknown> = {
						type: "thinking",
						thinking: sanitizeText(block.thinking),
					};
					if (block.thinkingSignature) {
						thinkingBlock.signature = block.thinkingSignature;
					}
					content.push(thinkingBlock);
				} else if (block.type === "toolCall") {
					// 过滤上游裁剪导致的孤儿 tool_use（与 responses 路径同样的处理）
					if (!answeredToolCallIds.has(block.id)) {
						pendingToolUseIds.add(block.id);
						continue;
					}
					content.push({
						type: "tool_use",
						id: block.id,
						name: block.name,
						input: block.arguments,
					});
					// 跟踪未完成的 tool_use
					pendingToolUseIds.add(block.id);
				}
			}
			if (content.length > 0) {
				converted.push({ role: "assistant", content });
			}
			continue;
		}

		if (message.role === "toolResult") {
			const toolResults: Record<string, unknown>[] = [];
			if (askedToolCallIds.has(message.toolCallId)) {
				toolResults.push(convertToolResult(message));
				// 标记此 toolCallId 已有对应的 tool_result
				pendingToolUseIds.delete(message.toolCallId);
			}

			let nextIndex = index + 1;
			while (nextIndex < messages.length && messages[nextIndex].role === "toolResult") {
				const nextMsg = messages[nextIndex] as ToolResultMessage;
				if (askedToolCallIds.has(nextMsg.toolCallId)) {
					toolResults.push(convertToolResult(nextMsg));
					// 标记此 toolCallId 已有对应的 tool_result
					pendingToolUseIds.delete(nextMsg.toolCallId);
				}
				nextIndex += 1;
			}
			index = nextIndex - 1;
			if (toolResults.length > 0) converted.push({ role: "user", content: toolResults });
		}
	}

	// 为未完成的 tool_use 补充错误的 tool_result，避免 API 报错
	// 在过滤后通常为 0；如果有剩余说明是中途被中断的 call，按原逻辑补充。
	if (pendingToolUseIds.size > 0) {
		const emittedToolUseIds = new Set<string>();
		for (const m of converted) {
			if (m && typeof m === "object" && Array.isArray((m as { content?: unknown }).content)) {
				for (const c of (m as { content: Record<string, unknown>[] }).content) {
					if (c && c.type === "tool_use" && typeof c.id === "string") {
						emittedToolUseIds.add(c.id);
					}
				}
			}
		}
		let orphanCount = 0;
		for (const toolUseId of pendingToolUseIds) {
			if (emittedToolUseIds.has(toolUseId)) {
				orphanCount += 1;
				converted.push({
					role: "user",
					content: [{
						type: "tool_result",
						tool_use_id: toolUseId,
						content: "[Error] Tool execution was interrupted",
						is_error: true,
					}],
				});
			}
		}
		if (orphanCount > 0) {
			console.warn(`[client-emulator] 补充 ${orphanCount} 个被截断的 tool_result`);
		}
	}

	return converted;
}

function convertToolResult(message: ToolResultMessage): Record<string, unknown> {
	return {
		type: "tool_result",
		tool_use_id: message.toolCallId,
		content: convertContentBlocks(message.content),
		is_error: message.isError,
	};
}

function convertTools(tools: Tool[] | undefined): Record<string, unknown>[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	return tools.map((tool) => {
		const parameters = isRecord(tool.parameters) ? tool.parameters : {};
		return {
			name: tool.name,
			description: tool.description,
			input_schema: {
				type: "object",
				properties: parameters.properties ?? {},
				required: parameters.required ?? [],
			},
		};
	});
}

function thinkingBudget(reasoning: SimpleStreamOptions["reasoning"], options?: SimpleStreamOptions): number | undefined {
	const level = reasoning as string | undefined;
	if (!level || level === "off") return undefined;
	const fromOptions = (options?.thinkingBudgets as Record<string, number> | undefined)?.[level];
	if (fromOptions) return fromOptions;
	if (level === "minimal") return 1024;
	if (level === "low") return 4096;
	if (level === "medium") return 10240;
	return 20480;
}

/**
 * 把 pi 的 ThinkingLevel 映射到 Claude 1M 模型的 output_config.effort 值。
 * Claude effort 枚举：low | medium | high | xhigh（无 minimal）。
 * minimal/low 都映到 low，让用户感受到推理强度从弱到强的连续梯度。
 */
function effortForReasoning(reasoning: SimpleStreamOptions["reasoning"]): string | undefined {
	const level = reasoning as string | undefined;
	if (!level || level === "off") return undefined;
	if (level === "minimal" || level === "low") return "low";
	if (level === "medium") return "medium";
	if (level === "high") return "high";
	if (level === "xhigh") return "xhigh";
	return undefined;
}

function buildAnthropicPayload(
	model: Model<Api>,
	context: Context,
	sessionId: string,
	options?: SimpleStreamOptions,
): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		model: resolveClaudeRequestModel(model.id),
		messages: convertMessages(context.messages),
		max_tokens: options?.maxTokens ?? Math.floor(model.maxTokens / 3),
		stream: true,
	};

	// system block 全部挂 ephemeral cache_control —— 200K 模型同样支持 prompt caching，
	// 不缓存会让长会话每轮重复计费。Claude Code 身份伪装行只在 1M 模型上加（与 Anthropic CLI 行为一致）。
	const systemBlocks: Record<string, unknown>[] = [];
	if (supportsOneMillionContext(model.id)) {
		systemBlocks.push({
			type: "text",
			text: "You are Claude Code, Anthropic's official CLI for Claude.",
			cache_control: { type: "ephemeral" },
		});
	}
	if (context.systemPrompt) {
		systemBlocks.push({
			type: "text",
			text: sanitizeText(context.systemPrompt),
			cache_control: { type: "ephemeral" },
		});
	}
	if (systemBlocks.length > 0) {
		payload.system = systemBlocks;
	}

	const tools = convertTools(context.tools);
	if (tools) {
		payload.tools = tools;
	}

	const reasoning = options?.reasoning;
	const reasoningOn = Boolean(reasoning && (reasoning as string) !== "off");
	if (supportsOneMillionContext(model.id)) {
		// 1M 上下文走 adaptive thinking + output_config.effort；effort 跟随用户选择，
		// reasoning 关闭时既不设 thinking 也不设 output_config，让模型按默认行为出回复。
		if (reasoningOn) {
			payload.thinking = { type: "adaptive" };
			const effort = effortForReasoning(reasoning);
			if (effort) payload.output_config = { effort };
		}
		payload.metadata = {
			user_id: JSON.stringify({
				device_id: createHash("sha256").update(`${homedir()}:pi-cc-cx`).digest("hex"),
				account_uuid: "",
				session_id: sessionId,
			}),
		};
	} else {
		const budget = thinkingBudget(reasoning, options);
		if (model.reasoning && budget) {
			payload.thinking = { type: "enabled", budget_tokens: budget };
		}
	}

	return payload;
}

function shapeForDebug(value: unknown, depth = 0): unknown {
	if (depth > 4) return Array.isArray(value) ? `[array:${value.length}]` : typeof value;
	if (value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "string") return value.length <= 200 ? value : `<string:${value.length}>`;
	if (Array.isArray(value)) return { __arrayLength: value.length, items: value.slice(0, 3).map((item) => shapeForDebug(item, depth + 1)) };
	if (isRecord(value)) {
		const output: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			output[key] = key.toLowerCase().includes("token") || key.toLowerCase().includes("key") ? "<redacted>" : shapeForDebug(item, depth + 1);
		}
		return output;
	}
	return typeof value;
}

function writeDebugRequest(headers: Record<string, string>, payload: Record<string, unknown>): void {
	if (process.env.PI_CC_CX_DEBUG !== "1") return;
	const redactedHeaders: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		redactedHeaders[key] = key.toLowerCase().includes("authorization") || key.toLowerCase().includes("key") ? "<redacted>" : value;
	}
	writeFileSync(
		join(process.cwd(), "pi-cc-cx-debug-request.json"),
		JSON.stringify({ headers: redactedHeaders, payload: shapeForDebug(payload) }, null, 2),
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCauseForLog(error: unknown): unknown {
	if (!error || typeof error !== "object" || !("cause" in error)) return undefined;
	return shapeForDebug((error as { cause?: unknown }).cause);
}

function isFetchNetworkError(error: unknown): boolean {
	return error instanceof TypeError && error.message === "fetch failed";
}

async function fetchWithRetry(endpoint: string, init: RequestInit, attempts = 3): Promise<Response> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await fetch(endpoint, init);
		} catch (error) {
			lastError = error;
			const signal = init.signal as AbortSignal | undefined;
			if (signal?.aborted || !isFetchNetworkError(error) || attempt >= attempts) break;
			console.warn(
				"[client-emulator Fetch Retry]",
				JSON.stringify({ endpoint, attempt, attempts, error: shapeForDebug(error), cause: errorCauseForLog(error) }),
			);
			await sleep(250 * attempt);
		}
	}
	throw lastError;
}

function parseSseChunk(buffer: string): { events: SseEvent[]; rest: string } {
	const events: SseEvent[] = [];
	let rest = buffer;
	let separatorIndex = findSseSeparator(rest);

	while (separatorIndex !== -1) {
		const raw = rest.slice(0, separatorIndex);
		rest = rest.slice(rest.startsWith(raw + "\r\n\r\n") ? separatorIndex + 4 : separatorIndex + 2);
		const event = parseSseEvent(raw);
		if (event) events.push(event);
		separatorIndex = findSseSeparator(rest);
	}

	return { events, rest };
}

function findSseSeparator(text: string): number {
	const lf = text.indexOf("\n\n");
	const crlf = text.indexOf("\r\n\r\n");
	if (lf === -1) return crlf;
	if (crlf === -1) return lf;
	return Math.min(lf, crlf);
}

function parseSseEvent(raw: string): SseEvent | undefined {
	let event = "message";
	const data: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (line.startsWith("event:")) {
			event = line.slice("event:".length).trim();
		} else if (line.startsWith("data:")) {
			data.push(line.slice("data:".length).trimStart());
		}
	}
	if (data.length === 0) return undefined;
	return { event, data: data.join("\n") };
}

function mapStopReason(reason: string | undefined): StopReason {
	if (reason === "max_tokens") return "length";
	if (reason === "tool_use") return "toolUse";
	if (reason === "end_turn" || reason === "stop_sequence" || reason === "pause_turn") return "stop";
	return "stop";
}

function readNumber(record: Record<string, unknown>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" ? value : undefined;
}

function applyUsage(output: AssistantMessage, usage: unknown, model: Model<Api>): void {
	if (!isRecord(usage)) return;
	output.usage.input = readNumber(usage, "input_tokens") ?? output.usage.input;
	output.usage.output = readNumber(usage, "output_tokens") ?? output.usage.output;
	output.usage.cacheRead = readNumber(usage, "cache_read_input_tokens") ?? output.usage.cacheRead;
	output.usage.cacheWrite = readNumber(usage, "cache_creation_input_tokens") ?? output.usage.cacheWrite;
	output.usage.totalTokens =
		output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
	calculateCost(model, output.usage);
}

function handleAnthropicEvent(
	event: Record<string, unknown>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<Api>,
): void {
	const type = stringValue(event.type);
	const blocks = output.content as StreamBlock[];

	if (type === "message_start" && isRecord(event.message)) {
		applyUsage(output, event.message.usage, model);
		return;
	}

	if (type === "content_block_start" && isRecord(event.content_block)) {
		const blockType = stringValue(event.content_block.type);
		const index = readNumber(event, "index") ?? output.content.length;

		if (blockType === "text") {
			output.content.push({ type: "text", text: "", index } as StreamBlock);
			stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
		} else if (blockType === "thinking") {
			output.content.push({ type: "thinking", thinking: "", index } as StreamBlock);
			stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
		} else if (blockType === "tool_use") {
			const toolCall: StreamBlock = {
				type: "toolCall",
				id: stringValue(event.content_block.id) ?? `tool-${index}`,
				name: stringValue(event.content_block.name) ?? "unknown",
				arguments: isRecord(event.content_block.input) ? event.content_block.input : {},
				partialJson: "",
				index,
			};
			output.content.push(toolCall);
			stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
		}
		return;
	}

	if (type === "content_block_delta" && isRecord(event.delta)) {
		const index = readNumber(event, "index");
		const contentIndex = blocks.findIndex((block) => block.index === index);
		const block = blocks[contentIndex];
		const deltaType = stringValue(event.delta.type);
		if (!block) return;

		if (deltaType === "text_delta" && block.type === "text") {
			const delta = stringContent(event.delta.text) ?? "";
			block.text += delta;
			stream.push({ type: "text_delta", contentIndex, delta, partial: output });
		} else if (deltaType === "thinking_delta" && block.type === "thinking") {
			const delta = stringContent(event.delta.thinking) ?? "";
			block.thinking += delta;
			stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
		} else if (deltaType === "signature_delta" && block.type === "thinking") {
			block.thinkingSignature = `${block.thinkingSignature ?? ""}${stringContent(event.delta.signature) ?? ""}`;
		} else if (deltaType === "input_json_delta" && block.type === "toolCall") {
			const delta = stringContent(event.delta.partial_json) ?? "";
			block.partialJson += delta;
			try {
				const parsed = JSON.parse(block.partialJson) as unknown;
				if (isRecord(parsed)) block.arguments = parsed;
			} catch {
				// Keep accumulating partial JSON.
			}
			stream.push({ type: "toolcall_delta", contentIndex, delta, partial: output });
		}
		return;
	}

	if (type === "content_block_stop") {
		const index = readNumber(event, "index");
		const contentIndex = blocks.findIndex((block) => block.index === index);
		const block = blocks[contentIndex];
		if (!block) return;

		delete (block as { index?: number }).index;
		if (block.type === "text") {
			stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
		} else if (block.type === "thinking") {
			stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
		} else if (block.type === "toolCall") {
			delete (block as { partialJson?: string }).partialJson;
			stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
		}
		return;
	}

	if (type === "message_delta") {
		if (isRecord(event.delta)) {
			output.stopReason = mapStopReason(stringValue(event.delta.stop_reason));
		}
		applyUsage(output, event.usage, model);
	}
}

function endpointForOpenAIResponses(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	// 兼容官方/类官方 Codex 路径：例如 gw2 配置为 /backend-api/codex，真实 Codex 风格应请求 /backend-api/codex/responses。
	if (/\/responses$/.test(trimmed)) return trimmed;
	if (/\/codex$/.test(trimmed)) return `${trimmed}/responses`;
	if (/\/v\d+$/.test(trimmed)) return `${trimmed}/responses`;
	return `${trimmed}/v1/responses`;
}

function normalizeResponsesIdPart(value: string): string {
	const normalized = value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
	return normalized.replace(/_+$/, "") || `id_${Date.now()}`;
}

function encodeTextSignature(id: string | undefined, phase: unknown): string | undefined {
	if (!id) return undefined;
	const payload: Record<string, unknown> = { v: 1, id };
	if (phase === "commentary" || phase === "final_answer") payload.phase = phase;
	return JSON.stringify(payload);
}

function decodeTextSignature(signature: string | undefined): { id?: string; phase?: string } {
	if (!signature) return {};
	try {
		const parsed = JSON.parse(signature) as unknown;
		if (isRecord(parsed) && parsed.v === 1 && typeof parsed.id === "string") {
			return {
				id: parsed.id,
				phase: typeof parsed.phase === "string" ? parsed.phase : undefined,
			};
		}
	} catch {
		// 兼容旧格式：签名直接就是 message id。
	}
	return { id: signature };
}

function isTokenworkResponsesProxy(baseUrl: string): boolean {
	try {
		return new URL(baseUrl).hostname.toLowerCase() === "tokenwork.app";
	} catch {
		return baseUrl.toLowerCase().includes("tokenwork.app");
	}
}

function shouldReplayResponsesReasoning(model: Model<Api>): boolean {
	// tokenwork.app 在 store=false 时不会持久化 rs_* reasoning item；
	// 多轮回放这些 item 会 404："Item with id 'rs_...' not found"。
	// Codex CLI 的 WS 长连接可用连接态续上下文，而这里走无状态 SSE，故对该中转剔除历史 reasoning item。
	return !isTokenworkResponsesProxy(model.baseUrl);
}

function convertResponsesMessages(model: Model<Api>, context: Context, options?: { includeSystemPrompt?: boolean }): Record<string, unknown>[] {
	const messages: Record<string, unknown>[] = [];

	if (options?.includeSystemPrompt !== false && context.systemPrompt) {
		messages.push({
			role: model.reasoning ? "developer" : "system",
			content: sanitizeText(context.systemPrompt),
		});
	}

	// 跟踪已有的 function_call，用于检测缺失的 function_call_output
	const pendingCallIds = new Set<string>();

	// 第一遍扫描：预先收集 toolCall / toolResult 的 call_id，用于过滤上游扩展
	// 裁剪后留下的孤儿 function_call 或孤儿 function_call_output。
	const askedCallIds = new Set<string>();
	const answeredCallIds = new Set<string>();
	for (const message of context.messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") {
					const [callId] = block.id.includes("|") ? block.id.split("|") : [block.id];
					askedCallIds.add(normalizeResponsesIdPart(callId));
				}
			}
		} else if (message.role === "toolResult") {
			const [callId] = message.toolCallId.split("|");
			answeredCallIds.add(normalizeResponsesIdPart(callId));
		}
	}

	let messageIndex = 0;
	for (const message of context.messages) {
		if (message.role === "user") {
			const content = typeof message.content === "string"
				? [{ type: "input_text", text: sanitizeText(message.content) }]
				: message.content.map((block) => block.type === "text"
					? { type: "input_text", text: sanitizeText(block.text) }
					: { type: "input_image", detail: "auto", image_url: `data:${block.mimeType};base64,${block.data}` });
			if (content.length > 0) messages.push({ role: "user", content });
			messageIndex += 1;
			continue;
		}
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "thinking" && block.thinkingSignature) {
					if (shouldReplayResponsesReasoning(model)) {
						try {
							const item = JSON.parse(block.thinkingSignature) as unknown;
							if (isRecord(item)) messages.push(item);
						} catch {
							// 无法回放的 reasoning 签名直接跳过，避免污染下一轮请求。
						}
					}
				} else if (block.type === "text") {
					const signature = decodeTextSignature(block.textSignature);
					messages.push({
						type: "message",
						role: "assistant",
						status: "completed",
						id: normalizeResponsesIdPart(signature.id ?? `msg_${messageIndex}`),
						phase: signature.phase,
						content: [{ type: "output_text", text: sanitizeText(block.text), annotations: [] }],
					});
				} else if (block.type === "toolCall") {
					const [callId, itemId] = block.id.includes("|") ? block.id.split("|") : [block.id, `fc_${block.id}`];
					const normalizedCallId = normalizeResponsesIdPart(callId);
					// 过滤：上游扩展 (om / context-prune / context-mode) 可能丢掉部分
					// toolResult，导致 function_call 孤儿出现在 context 中。
					// 这样的孤儿子图在 responses API 上必然报错，不如在这里直接丢弃。
					if (!answeredCallIds.has(normalizedCallId)) {
						pendingCallIds.add(normalizedCallId);
						continue;
					}
					messages.push({
						type: "function_call",
						id: normalizeResponsesIdPart(itemId),
						call_id: normalizedCallId,
						name: block.name,
						arguments: JSON.stringify(block.arguments),
					});
					// 跟踪未完成的 function_call
					pendingCallIds.add(normalizedCallId);
				}
			}
			messageIndex += 1;
			continue;
		}

		if (message.role === "toolResult") {
			const [callId] = message.toolCallId.split("|");
			const normalizedCallId = normalizeResponsesIdPart(callId);
			if (!askedCallIds.has(normalizedCallId)) {
				messageIndex += 1;
				continue;
			}
			const textResult = message.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			const hasImages = message.content.some((block) => block.type === "image");
			let output: string | Record<string, unknown>[] = sanitizeText(textResult || "(empty tool result)");
			if (hasImages && model.input.includes("image")) {
				const parts: Record<string, unknown>[] = [];
				if (textResult) parts.push({ type: "input_text", text: sanitizeText(textResult) });
				for (const block of message.content) {
					if (block.type === "image") {
						parts.push({ type: "input_image", detail: "auto", image_url: `data:${block.mimeType};base64,${block.data}` });
					}
				}
				output = parts;
			}
			messages.push({ type: "function_call_output", call_id: normalizedCallId, output });
			// 标记此 call_id 已有对应的 output
			pendingCallIds.delete(normalizedCallId);
			messageIndex += 1;
		}
	}

	// 为上游扩展丢掉的 function_call 补充错误输出（如果它们仍被输出到 messages）。
	// 在过滤后通常为 0；如果有剩余说明是中途被中断的 call，按原逻辑补充。
	if (pendingCallIds.size > 0 && process.env.CLIENT_EMULATOR_DEBUG_ORPHANS === "1") {
		console.warn(`[client-emulator] 过滤 ${pendingCallIds.size} 个孤儿的 function_call（上游上下文裁剪导致 toolResult 丢失）`);
	}
	// 仍保留透传：被输出的 function_call 若上下文裁剪发生在转换之后，
	// 仍需要合成 output 避免 API 报错。
	const emittedCallIds = new Set<string>();
	for (const m of messages) {
		if (m && typeof m === "object" && m.type === "function_call" && typeof m.call_id === "string") {
			emittedCallIds.add(m.call_id);
		}
	}
	for (const callId of pendingCallIds) {
		if (emittedCallIds.has(callId)) {
			messages.push({
				type: "function_call_output",
				call_id: callId,
				output: "[Error] Tool execution was interrupted",
			});
		}
	}

	return messages;
}

function convertResponsesTools(tools: Tool[] | undefined): Record<string, unknown>[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	return tools.map((tool) => ({
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		strict: false,
	}));
}

function buildOpenAIResponsesPayload(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		model: model.id,
		store: false,
		stream: true,
		instructions: context.systemPrompt ? sanitizeText(context.systemPrompt) : "You are a helpful assistant.",
		input: convertResponsesMessages(model, context, { includeSystemPrompt: false }),
		text: { verbosity: "low" },
		include: ["reasoning.encrypted_content"],
		prompt_cache_key: options?.sessionId,
		tool_choice: "auto",
		parallel_tool_calls: true,
		client_metadata: {
			"x-codex-installation-id": codexInstallationId(),
		},
	};

	if (options?.maxTokens) payload.max_output_tokens = options.maxTokens;
	if (options?.temperature !== undefined) payload.temperature = options.temperature;

	const tools = convertResponsesTools(context.tools);
	if (tools) payload.tools = tools;

	if (model.reasoning) {
		const reasoning = options?.reasoning as string | undefined;
		if (reasoning && reasoning !== "off") {
			payload.reasoning = {
				effort: (model.thinkingLevelMap as Record<string, string | null> | undefined)?.[reasoning] ?? reasoning,
				summary: "auto",
			};
		} else if ((model.thinkingLevelMap as Record<string, string | null> | undefined)?.off !== null) {
			payload.reasoning = { effort: (model.thinkingLevelMap as Record<string, string | null> | undefined)?.off ?? "none" };
		}
	}

	return payload;
}

function cachedTokenCount(usage: Record<string, unknown>): number {
	const details = usage.input_tokens_details;
	if (!isRecord(details)) return 0;
	return readNumber(details, "cached_tokens") ?? readNumber(details, "cache_read_tokens") ?? 0;
}

function mapResponsesStopReason(status: string | undefined): StopReason {
	if (status === "incomplete") return "length";
	if (status === "failed" || status === "cancelled") return "error";
	return "stop";
}

function findOrCreateResponsesTextBlock(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): { block: TextContent & { index?: number }; contentIndex: number } {
	const blocks = output.content as (TextContent & { index?: number })[];
	const lastIndex = blocks.length - 1;
	const last = blocks[lastIndex];
	if (last?.type === "text") return { block: last, contentIndex: lastIndex };
	const block: TextContent & { index?: number } = { type: "text", text: "" };
	output.content.push(block);
	stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
	return { block, contentIndex: output.content.length - 1 };
}

function handleResponsesEvent(
	event: Record<string, unknown>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	state: { currentContentIndex?: number; currentItem?: Record<string, unknown> },
): void {
	const type = stringValue(event.type);
	const blocks = output.content as (StreamBlock | (TextContent & { partialJson?: string; textSignature?: string }))[];

	if (type === "response.created" && isRecord(event.response)) {
		const responseId = stringValue(event.response.id);
		if (responseId) output.responseId = responseId;
		return;
	}

	if (type === "response.output_item.added" && isRecord(event.item)) {
		state.currentItem = event.item;
		const itemType = stringValue(event.item.type);
		if (itemType === "reasoning") {
			output.content.push({ type: "thinking", thinking: "" } as ThinkingContent);
			state.currentContentIndex = output.content.length - 1;
			stream.push({ type: "thinking_start", contentIndex: state.currentContentIndex, partial: output });
		} else if (itemType === "message") {
			output.content.push({ type: "text", text: "" } as TextContent);
			state.currentContentIndex = output.content.length - 1;
			stream.push({ type: "text_start", contentIndex: state.currentContentIndex, partial: output });
		} else if (itemType === "function_call") {
			const block: ToolCall & { partialJson: string } = {
				type: "toolCall",
				id: `${stringValue(event.item.call_id) ?? `call_${Date.now()}`}|${stringValue(event.item.id) ?? `fc_${Date.now()}`}`,
				name: stringValue(event.item.name) ?? "unknown",
				arguments: {},
				partialJson: stringContent(event.item.arguments) ?? "",
			};
			output.content.push(block);
			state.currentContentIndex = output.content.length - 1;
			stream.push({ type: "toolcall_start", contentIndex: state.currentContentIndex, partial: output });
		}
		return;
	}

	if (type === "response.output_text.delta" || type === "response.refusal.delta") {
		const delta = stringContent(event.delta) ?? "";
		const { block, contentIndex } = findOrCreateResponsesTextBlock(output, stream);
		block.text += delta;
		stream.push({ type: "text_delta", contentIndex, delta, partial: output });
		return;
	}

	if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") {
		const delta = stringContent(event.delta) ?? "";
		const contentIndex = state.currentContentIndex ?? output.content.length - 1;
		const block = blocks[contentIndex];
		if (block?.type !== "thinking") return;
		block.thinking += delta;
		stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
		return;
	}

	if (type === "response.reasoning_summary_part.done") {
		const contentIndex = state.currentContentIndex ?? output.content.length - 1;
		const block = blocks[contentIndex];
		if (block?.type !== "thinking") return;
		block.thinking += "\n\n";
		stream.push({ type: "thinking_delta", contentIndex, delta: "\n\n", partial: output });
		return;
	}

	if (type === "response.function_call_arguments.delta") {
		const contentIndex = state.currentContentIndex ?? output.content.length - 1;
		const block = blocks[contentIndex];
		if (block?.type !== "toolCall") return;
		const delta = stringContent(event.delta) ?? "";
		block.partialJson = `${block.partialJson ?? ""}${delta}`;
		block.arguments = parseStreamingJson(block.partialJson) as Record<string, unknown>;
		stream.push({ type: "toolcall_delta", contentIndex, delta, partial: output });
		return;
	}

	if (type === "response.function_call_arguments.done") {
		const contentIndex = state.currentContentIndex ?? output.content.length - 1;
		const block = blocks[contentIndex];
		if (block?.type !== "toolCall") return;
		block.partialJson = stringContent(event.arguments) ?? block.partialJson ?? "{}";
		block.arguments = parseStreamingJson(block.partialJson) as Record<string, unknown>;
		return;
	}

	if (type === "response.output_item.done" && isRecord(event.item)) {
		const itemType = stringValue(event.item.type);
		const contentIndex = state.currentContentIndex ?? output.content.length - 1;
		const block = blocks[contentIndex];
		if (!block) return;

		if (itemType === "reasoning" && block.type === "thinking") {
			block.thinkingSignature = JSON.stringify(event.item);
			stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
		} else if (itemType === "message" && block.type === "text") {
			if (Array.isArray(event.item.content)) {
				block.text = event.item.content
					.map((part) => isRecord(part) ? stringContent(part.text) ?? stringContent(part.refusal) ?? "" : "")
					.join("") || block.text;
			}
			block.textSignature = encodeTextSignature(stringValue(event.item.id), event.item.phase);
			stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
		} else if (itemType === "function_call" && block.type === "toolCall") {
			delete (block as { partialJson?: string }).partialJson;
			stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
		}
		state.currentContentIndex = undefined;
		state.currentItem = undefined;
		return;
	}

	if (type === "response.completed" && isRecord(event.response)) {
		const responseId = stringValue(event.response.id);
		if (responseId) output.responseId = responseId;
		if (isRecord(event.response.usage)) {
			const cached = cachedTokenCount(event.response.usage);
			const inputTokens = readNumber(event.response.usage, "input_tokens") ?? 0;
			const outputTokens = readNumber(event.response.usage, "output_tokens") ?? 0;
			output.usage = {
				input: Math.max(0, inputTokens - cached),
				output: outputTokens,
				cacheRead: cached,
				cacheWrite: 0,
				totalTokens: readNumber(event.response.usage, "total_tokens") ?? inputTokens + outputTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			calculateCost(model, output.usage);
		}
		output.stopReason = mapResponsesStopReason(stringValue(event.response.status));
		if (output.content.some((block) => block.type === "toolCall") && output.stopReason === "stop") {
			output.stopReason = "toolUse";
		}
		return;
	}

	if (type === "response.failed" && isRecord(event.response)) {
		const error = isRecord(event.response.error) ? event.response.error : undefined;
		const errorCode = error ? stringValue(error.code) ?? "unknown" : "response.failed";
		const errorMsg = error ? stringValue(error.message) ?? "no message" : "response.failed";
		// 记录详细的错误日志，方便调试
		console.error('[client-emulator Codex Error]', JSON.stringify({
			type: 'response.failed',
			code: errorCode,
			message: errorMsg,
			rawEvent: event,
			timestamp: new Date().toISOString()
		}, null, 2));
		throw new Error(`client-emulator Codex error: ${errorCode}: ${errorMsg}`);
	}

	if (type === "error") {
		// 兼容嵌套的 error 对象（如 {error: {code: "context_length_exceeded", message: "..."}}）
		const nestedError = isRecord(event.error) ? event.error : undefined;
		const errorCode = stringValue(nestedError?.code) ?? stringValue(event.code) ?? "error";
		const errorMsg = stringValue(nestedError?.message) ?? stringValue(event.message) ?? "unknown error";
		// 记录详细的错误日志，方便调试
		console.error('[client-emulator Codex Error]', JSON.stringify({
			type: 'sse_error',
			code: errorCode,
			message: errorMsg,
			rawEvent: event,
			timestamp: new Date().toISOString()
		}, null, 2));
		// 上下文溢出错误需要以 context_length_exceeded 开头，让 pi 自动 compact 重试
		if (errorCode === "context_length_exceeded" || CLAUDE_OVERFLOW_PATTERNS.some((p) => p.test(errorMsg))) {
			throw new Error(`context_length_exceeded: ${errorMsg}`);
		}
		throw new Error(`client-emulator Codex error: ${errorCode}: ${errorMsg}`);
	}
}

async function processOpenAIResponsesSse(
	response: Response,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<Api>,
): Promise<void> {
	if (!response.body) throw new Error("client-emulator Codex response did not include a stream body");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const state: { currentContentIndex?: number; currentItem?: Record<string, unknown> } = {};
	let buffer = "";

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const parsed = parseSseChunk(buffer);
		buffer = parsed.rest;
		for (const sse of parsed.events) {
			if (sse.data === "[DONE]") continue;
			const event = JSON.parse(sse.data) as unknown;
			if (isRecord(event)) handleResponsesEvent(event, output, stream, model, state);
		}
	}

	const finalParsed = parseSseChunk(buffer + decoder.decode());
	for (const sse of finalParsed.events) {
		if (sse.data === "[DONE]") continue;
		const event = JSON.parse(sse.data) as unknown;
		if (isRecord(event)) handleResponsesEvent(event, output, stream, model, state);
	}
}

function streamCcSwitchCodexResponses(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		try {
			const apiKey = options?.apiKey;
			if (!apiKey) throw new Error("Missing Codex credential");

			let payload = buildOpenAIResponsesPayload(model, context, options);
			const payloadOverride = await options?.onPayload?.(payload, model);
			if (payloadOverride !== undefined) payload = payloadOverride as Record<string, unknown>;
			const sessionId = options?.sessionId ?? codexUuidV7();
			const terminalHeaders = buildCodexTerminalHeaders(sessionId);
			const userHeaders: Record<string, string> = { ...(model.headers ?? {}), ...(options?.headers ?? {}) };
			for (const key of Object.keys(userHeaders)) {
				const normalized = key.toLowerCase();
				if (
					normalized === "originator" ||
					normalized === "user-agent" ||
					normalized === "openai-beta" ||
					normalized === "chatgpt-account-id" ||
					normalized === "x-codex-beta-features" ||
					normalized === "x-codex-turn-metadata" ||
					normalized === "x-codex-window-id" ||
					normalized === "x-client-request-id" ||
					normalized === "session-id" ||
					normalized === "thread-id"
				) {
					delete userHeaders[key];
				}
			}
			const mergedHeaders = { ...userHeaders, ...terminalHeaders };
			const headers: Record<string, string> = {
				...mergedHeaders,
				accept: mergedHeaders.accept ?? "text/event-stream",
				"content-type": mergedHeaders["content-type"] ?? mergedHeaders["Content-Type"] ?? "application/json",
				authorization: `Bearer ${apiKey}`,
			};
			writeDebugRequest(headers, payload);

			const endpoint = endpointForOpenAIResponses(model.baseUrl);
			const response = await fetchWithRetry(endpoint, {
				method: "POST",
				headers,
				body: JSON.stringify(payload),
				signal: options?.signal,
			});
			await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, model);

			if (!response.ok) {
				throw new Error(`client-emulator Codex request failed: ${response.status} at ${endpoint}: ${await response.text()}`);
			}

			stream.push({ type: "start", partial: output });
			await processOpenAIResponsesSse(response, output, stream, model);
			if (options?.signal?.aborted) throw new Error("Request was aborted");
			stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
			stream.end();
		} catch (error) {
			// 记录详细的错误日志，方便调试；用户主动 Esc/abort 不打印大段错误，避免干扰 TUI。
			const isAbort =
				options?.signal?.aborted ||
				(error instanceof Error && (
					error.name === "AbortError" ||
					error.message === "This operation was aborted" ||
					error.message === "Request was aborted"
				));
			const errorDetails = {
				provider: model.provider,
				model: model.id,
				api: model.api,
				endpoint: endpointForOpenAIResponses(model.baseUrl),
				error: error instanceof Error ? {
					message: error.message,
					stack: error.stack,
					name: error.name,
					cause: errorCauseForLog(error),
				} : error,
				timestamp: new Date().toISOString()
			};
			if (!isAbort) {
				console.error('[client-emulator Codex Error]', JSON.stringify(errorDetails, null, 2));
			}

			for (const block of output.content) {
				delete (block as { index?: number }).index;
				delete (block as { partialJson?: string }).partialJson;
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

function streamCcSwitchAnthropic(
	authKind: AuthKind,
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
	useLiveClaudeConfig = true,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		try {
			const liveClaude = useLiveClaudeConfig ? loadClaudeConfig() : undefined;
			const runtimeModel = resolveRuntimeClaudeModel(model, liveClaude);
			output.model = runtimeModel.id;
			const apiKey = liveClaude?.apiKey ?? options?.apiKey;
			if (!apiKey) throw new Error("Missing Claude credential");

			const sessionId = randomUUID();
			const headers: Record<string, string> = {
				accept: "application/json",
				"content-type": "application/json",
				"anthropic-version": "2023-06-01",
				"anthropic-dangerous-direct-browser-access": "true",
				"user-agent": claudeCodeUserAgent(),
				"x-app": "cli",
				"x-claude-code-session-id": sessionId,
				"x-stainless-arch": arch(),
				"x-stainless-lang": "js",
				"x-stainless-os": mappedStainlessOs(),
				"x-stainless-package-version": anthropicSdkVersion(),
				"x-stainless-retry-count": "0",
				"x-stainless-runtime": "node",
				"x-stainless-runtime-version": process.version,
				"x-stainless-timeout": "600",
			};
			Object.assign(headers, model.headers ?? {}, options?.headers ?? {});
			const requestModel = resolveClaudeRequestModel(runtimeModel.id);
			const betaHeader = anthropicBetaHeader(requestModel, options?.reasoning);
			if (betaHeader) {
				headers["anthropic-beta"] = betaHeader;
			}
			const runtimeAuthKind = liveClaude?.authKind ?? authKind;
			if (runtimeAuthKind === "bearer") {
				headers.Authorization = `Bearer ${apiKey}`;
			} else {
				headers["x-api-key"] = apiKey;
			}

			let payload = buildAnthropicPayload(runtimeModel, context, sessionId, options);
			const payloadOverride = await options?.onPayload?.(payload, runtimeModel);
			if (payloadOverride !== undefined) payload = payloadOverride as Record<string, unknown>;
			writeDebugRequest(headers, payload);
			const response = await fetch(endpointForAnthropicMessages(runtimeModel.baseUrl), {
				method: "POST",
				headers,
				body: JSON.stringify(payload),
				signal: options?.signal,
			});
			await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, runtimeModel);

			if (!response.ok) {
				throw new Error(`client-emulator Claude request failed: ${response.status} ${await response.text()}`);
			}
			if (!response.body) {
				throw new Error("client-emulator Claude response did not include a stream body");
			}

			stream.push({ type: "start", partial: output });
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const parsed = parseSseChunk(buffer);
				buffer = parsed.rest;
				for (const sse of parsed.events) {
					if (sse.event === "error") {
						// 记录详细的错误日志，方便调试
						console.error('[client-emulator Claude Error]', JSON.stringify({
							type: 'sse_error',
							event: sse.event,
							data: sse.data,
							timestamp: new Date().toISOString()
						}, null, 2));
						// 上下文溢出错误需要以 context_length_exceeded 开头，让 pi 自动 compact 重试
						if (CLAUDE_OVERFLOW_PATTERNS.some((p) => p.test(sse.data))) {
							throw new Error(`context_length_exceeded: ${sse.data}`);
						}
						throw new Error(`client-emulator Claude error: ${sse.data}`);
					}
					const event = JSON.parse(sse.data) as unknown;
					if (isRecord(event)) handleAnthropicEvent(event, output, stream, runtimeModel);
				}
			}

			const finalParsed = parseSseChunk(buffer + decoder.decode());
			for (const sse of finalParsed.events) {
				const event = JSON.parse(sse.data) as unknown;
				if (isRecord(event)) handleAnthropicEvent(event, output, stream, runtimeModel);
			}

			if (options?.signal?.aborted) throw new Error("Request was aborted");
			stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
			stream.end();
		} catch (error) {
			// 记录详细的错误日志，方便调试
			const errorDetails = {
				provider: model.provider,
				model: output.model,
				api: model.api,
				error: error instanceof Error ? {
					message: error.message,
					stack: error.stack,
					name: error.name
				} : error,
				timestamp: new Date().toISOString()
			};
			console.error('[client-emulator Claude Error]', JSON.stringify(errorDetails, null, 2));

			for (const block of output.content) {
				delete (block as { index?: number }).index;
				delete (block as { partialJson?: string }).partialJson;
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

function contentToPromptText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content.map((block) => block.type === "text" ? block.text : `[image:${block.mimeType}]`).join("\n");
}

function contextToClaudeCliPrompt(context: Context): string {
	if (process.env.PI_CLAUDE_CLI_FULL_CONTEXT !== "1") {
		for (let i = context.messages.length - 1; i >= 0; i -= 1) {
			const message = context.messages[i];
			if (message.role === "user") return contentToPromptText(message.content);
		}
		return "";
	}
	const parts: string[] = [];
	for (const message of context.messages) {
		if (message.role === "user") parts.push(`User:\n${contentToPromptText(message.content)}`);
		else if (message.role === "assistant") {
			const text = message.content.filter((block): block is TextContent => block.type === "text").map((block) => block.text).join("\n");
			if (text.trim()) parts.push(`Assistant:\n${text}`);
		} else if (message.role === "toolResult") {
			parts.push(`Tool result for ${message.toolCallId}:\n${contentToPromptText(message.content)}`);
		}
	}
	return parts.join("\n\n");
}

function streamClaudeCli(_model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages" as Api,
			provider: "claude-cli",
			model: "current",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		try {
			const prompt = contextToClaudeCliPrompt(context);
			const bundledClaudeExe = "D:/ProgramFiles/nvm/v20.20.2/node_modules/@anthropic-ai/claude-code/bin/claude.exe";
			const command = process.env.PI_CLAUDE_CLI_COMMAND || (existsSync(bundledClaudeExe) ? bundledClaudeExe : "claude");
			const extraArgs = (process.env.PI_CLAUDE_CLI_EXTRA_ARGS || "").split(/\s+/).filter(Boolean);
			const args = [...extraArgs, "-p", prompt];
			const useShell = !command.toLowerCase().endsWith(".exe");
			console.error("[claude-cli provider]", JSON.stringify({ command, args: [...extraArgs, "-p", `<prompt:${prompt.length}>`], cwd: process.cwd(), shell: useShell, timestamp: new Date().toISOString() }, null, 2));
			const child = spawn(command, args, { cwd: process.cwd(), shell: useShell, windowsHide: true, env: process.env });
			let stderr = "";
			let text = "";
			let started = false;
			const abort = () => child.kill();
			options?.signal?.addEventListener("abort", abort, { once: true });
			child.stdout.on("data", (chunk) => {
				const delta = Buffer.from(chunk).toString("utf8");
				if (!started) {
					started = true;
					output.content.push({ type: "text", text: "" } as TextContent);
					stream.push({ type: "start", partial: output });
					stream.push({ type: "text_start", contentIndex: 0, partial: output });
				}
				text += delta;
				(output.content[0] as TextContent).text = text;
				stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
			});
			child.stderr.on("data", (chunk) => { stderr += Buffer.from(chunk).toString("utf8"); });
			child.on("error", (error) => {
				output.stopReason = "error";
				output.errorMessage = error.message;
				stream.push({ type: "error", reason: "error", error: output });
				stream.end();
			});
			child.on("close", (code) => {
				options?.signal?.removeEventListener("abort", abort);
				if (options?.signal?.aborted) {
					output.stopReason = "aborted";
					output.errorMessage = "Request was aborted";
					stream.push({ type: "error", reason: "aborted", error: output });
					stream.end();
					return;
				}
				if (code !== 0) {
					output.stopReason = "error";
					output.errorMessage = stderr.trim() || `claude exited with code ${code}`;
					stream.push({ type: "error", reason: "error", error: output });
					stream.end();
					return;
				}
				if (!started) {
					output.content.push({ type: "text", text: "" } as TextContent);
					stream.push({ type: "start", partial: output });
					stream.push({ type: "text_start", contentIndex: 0, partial: output });
				}
				stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
				stream.push({ type: "done", reason: "stop", message: output });
				stream.end();
			});
		} catch (error) {
			output.stopReason = "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason: "error", error: output });
			stream.end();
		}
	})();
	return stream;
}

function uniqueExistingPaths(paths: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const candidate of paths) {
		const normalized = resolve(candidate);
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		if (existsSync(normalized)) result.push(normalized);
	}
	return result;
}

function readModelsJsonFile(filePath: string): ModelsJsonConfig | undefined {
	try {
		const parsed = JSON.parse(stripJsonComments(readFileSync(filePath, "utf8"))) as unknown;
		if (!isRecord(parsed)) return undefined;
		return { providers: recordValue(parsed.providers) as Record<string, ModelsJsonProviderConfig> | undefined };
	} catch (error) {
		loadDiagnostics.modelsJson = `models.json: failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`;
		return undefined;
	}
}

function loadModelsJsonConfigs(cwd = process.cwd()): LoadedModelsJsonConfig[] {
	const candidates = uniqueExistingPaths([
		join(homedir(), ".pi", "agent", "models.json"),
		join(cwd, ".pi", "models.json"),
		join(cwd, ".pi", "agent", "models.json"),
	]);
	const configs: LoadedModelsJsonConfig[] = [];
	for (const filePath of candidates) {
		const config = readModelsJsonFile(filePath);
		if (config) configs.push({ path: filePath, config });
	}
	if (configs.length === 0) loadDiagnostics.modelsJson = "models.json: no ~/.pi/agent/models.json or project .pi/models.json found";
	return configs;
}

function normalizeEmulatedClient(value: unknown): EmulatedClient | "auto" | "off" | undefined {
	const normalized = stringValue(value)?.toLowerCase();
	if (normalized === "claude" || normalized === "anthropic") return "claude";
	if (normalized === "codex" || normalized === "openai" || normalized === "responses") return "codex";
	if (normalized === "auto") return "auto";
	if (normalized === "off" || normalized === "false" || normalized === "none" || normalized === "disabled") return "off";
	return undefined;
}

function normalizeAuthKind(value: unknown, fallback: AuthKind): AuthKind {
	const normalized = stringValue(value)?.toLowerCase();
	if (normalized === "bearer" || normalized === "authorization" || normalized === "auth-token") return "bearer";
	if (normalized === "api-key" || normalized === "x-api-key" || normalized === "key") return "api-key";
	return fallback;
}

function inferEmulatedClient(providerName: string, provider: ModelsJsonProviderConfig, model: ModelsJsonModelConfig): EmulatedClient | undefined {
	const explicit = normalizeEmulatedClient(model.clientEmulator ?? model.emulateClient ?? provider.clientEmulator ?? provider.emulateClient);
	if (explicit === "off") return undefined;
	if (explicit === "claude" || explicit === "codex") return explicit;

	const api = stringValue(model.api ?? provider.api)?.toLowerCase() ?? "";
	const modelId = stringValue(model.id)?.toLowerCase() ?? "";
	const providerId = providerName.toLowerCase();
	const haystack = `${providerId} ${modelId} ${api}`;

	if (api.includes("client-emulator")) return undefined;
	if (api.includes("anthropic") || api.includes("claude") || /(^|[^a-z])claude([^a-z]|$)/.test(haystack)) return "claude";
	if (api.includes("openai-responses") || api.includes("openai-codex") || api.includes("responses")) return "codex";
	if (/(^|[^a-z])(codex|gpt-|gpt\d|o\d|chatgpt)([^a-z]|$)/.test(haystack)) return "codex";
	return undefined;
}

function sanitizeProviderName(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "provider";
}

function parseInputTypes(value: unknown, fallback: ("text" | "image")[]): ("text" | "image")[] {
	if (!Array.isArray(value)) return fallback;
	const result = value.filter((item): item is "text" | "image" => item === "text" || item === "image");
	return result.length > 0 ? uniqueStrings(result) as ("text" | "image")[] : fallback;
}

function parseThinkingLevelMap(value: unknown): Record<string, string | null> | undefined {
	if (!isRecord(value)) return undefined;
	const result: Record<string, string | null> = {};
	for (const [key, item] of Object.entries(value)) {
		if (item === null || typeof item === "string") result[key] = item;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function parseCost(value: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } {
	const record = recordValue(value);
	return {
		input: numberValue(record?.input) ?? ZERO_COST.input,
		output: numberValue(record?.output) ?? ZERO_COST.output,
		cacheRead: numberValue(record?.cacheRead) ?? ZERO_COST.cacheRead,
		cacheWrite: numberValue(record?.cacheWrite) ?? ZERO_COST.cacheWrite,
	};
}

function buildModelsJsonModelConfig(provider: ModelsJsonProviderConfig, model: ModelsJsonModelConfig, kind?: EmulatedClient): Record<string, unknown> | undefined {
	const id = stringValue(model.id);
	if (!id) return undefined;
	const displayName = stringValue(model.name) ?? id;
	const contextWindow = numberValue(model.contextWindow) ?? (kind === "claude" ? claudeContextWindow(id) : kind === "codex" ? 1000000 : 128000);
	const maxTokens = numberValue(model.maxTokens) ?? (kind ? 64000 : 16384);
	const modelHeaders = stringRecordValue(model.headers);
	return {
		id,
		name: kind ? `${displayName} (${kind === "claude" ? "Claude" : "Codex"} emulated)` : displayName,
		api: model.api ?? provider.api,
		reasoning: boolValue(model.reasoning) ?? (kind ? true : false),
		thinkingLevelMap: parseThinkingLevelMap(model.thinkingLevelMap) ?? (kind === "claude" && supportsOneMillionContext(id) ? { xhigh: "xhigh" } : undefined),
		input: parseInputTypes(model.input, TEXT_IMAGE_INPUT),
		cost: parseCost(model.cost),
		contextWindow,
		maxTokens,
		headers: modelHeaders,
		compat: model.compat,
	};
}

function createModelsJsonEmulatorApi(sourceProvider: string, kind: EmulatedClient, authKind: AuthKind): Api {
	return `client-emulator-${kind}-${authKind}-${sanitizeProviderName(sourceProvider)}` as Api;
}

function createModelsJsonStream(kind: EmulatedClient, authKind: AuthKind) {
	return kind === "claude"
		? ((model: Model<Api>, context: Context, options?: SimpleStreamOptions) => streamCcSwitchAnthropic(authKind, model, context, options, false))
		: ((model: Model<Api>, context: Context, options?: SimpleStreamOptions) => streamCcSwitchCodexResponses(model, context, options));
}

function registerModelsJsonEmulators(pi: ExtensionAPI): RegisteredModelEmulator[] {
	const configs = loadModelsJsonConfigs();
	const groups = new Map<string, {
		providerName: string;
		sourceProvider: string;
		baseUrl: string;
		apiKey: string;
		headers?: Record<string, string>;
		models: Record<string, unknown>[];
		streams: Map<string, { api: Api; kind: EmulatedClient; authKind: AuthKind; modelIds: string[] }>;
	}>();

	for (const loaded of configs) {
		for (const [sourceProvider, rawProvider] of Object.entries(loaded.config.providers ?? {})) {
			const provider = rawProvider as ModelsJsonProviderConfig;
			const baseUrl = stringValue(provider.baseUrl);
			const apiKey = stringValue(provider.apiKey);
			const models = Array.isArray(provider.models) ? provider.models : [];
			if (!baseUrl || !apiKey || models.length === 0) continue;
			let group = groups.get(sourceProvider);
			if (!group) {
				group = {
					providerName: sourceProvider,
					sourceProvider,
					baseUrl,
					apiKey,
					headers: stringRecordValue(provider.headers),
					models: [],
					streams: new Map(),
				};
				groups.set(sourceProvider, group);
			}
			for (const rawModel of models) {
				const model = isRecord(rawModel) ? rawModel as ModelsJsonModelConfig : undefined;
				if (!model) continue;
				const kind = inferEmulatedClient(sourceProvider, provider, model);
				const modelConfig = buildModelsJsonModelConfig(provider, model, kind);
				if (!modelConfig) continue;
				if (kind) {
					const authKind = normalizeAuthKind(model.authKind ?? model.emulateAuthKind ?? provider.authKind ?? provider.emulateAuthKind, kind === "claude" ? "api-key" : "bearer");
					const streamKey = `${kind}:${authKind}`;
					let stream = group.streams.get(streamKey);
					if (!stream) {
						stream = { api: createModelsJsonEmulatorApi(sourceProvider, kind, authKind), kind, authKind, modelIds: [] };
						group.streams.set(streamKey, stream);
					}
					modelConfig.api = stream.api;
					stream.modelIds.push(String(modelConfig.id));
				}
				group.models.push(modelConfig);
			}
		}
	}

	const registered: RegisteredModelEmulator[] = [];
	for (const group of groups.values()) {
		const streams = Array.from(group.streams.values());
		if (streams.length === 0) continue;
		const [primaryStream, ...additionalStreams] = streams;
		pi.registerProvider(group.providerName, {
			baseUrl: group.baseUrl,
			apiKey: piLiteralConfigValue(group.apiKey),
			api: primaryStream.api,
			headers: group.headers,
			models: group.models as never,
			streamSimple: createModelsJsonStream(primaryStream.kind, primaryStream.authKind),
		});
		for (const stream of additionalStreams) {
			pi.registerProvider(group.providerName, {
				api: stream.api,
				streamSimple: createModelsJsonStream(stream.kind, stream.authKind),
			});
		}
		for (const stream of streams) {
			registered.push({
				providerName: group.providerName,
				kind: stream.kind,
				sourceProvider: group.sourceProvider,
				modelIds: stream.modelIds,
			});
		}
	}
	return registered;
}

export default function (pi: ExtensionAPI) {
	const modelsJsonEmulators = registerModelsJsonEmulators(pi);

	const claude = loadClaudeConfig();
	if (claude) {
		pi.registerProvider("client-emulator-local-claude", {
			name: "Client Emulator Claude (local Claude/pi-cc-cx config)",
			baseUrl: claude.baseUrl,
			apiKey: piLiteralConfigValue(claude.apiKey),
			api: "client-emulator-anthropic" as Api,
			models: claude.models.map((model) => {
				const displayModel = isCurrentClaudeModel(model) ? (claude.currentModel ?? "unknown") : model;
				return {
					id: model,
					name: isCurrentClaudeModel(model)
						? `Client Emulator Claude (current: ${displayModel})`
						: `Client Emulator Claude (${model})`,
					reasoning: true,
					thinkingLevelMap: supportsOneMillionContext(displayModel) ? { xhigh: "xhigh" } : undefined,
					input: TEXT_IMAGE_INPUT,
					cost: ZERO_COST,
					contextWindow: claudeContextWindow(displayModel),
					maxTokens: 64000,
				};
			}),
			streamSimple: (model, context, options) =>
				streamCcSwitchAnthropic(claude.authKind, model, context, options, true),
		});
	}

	pi.registerProvider("client-emulator-claude-cli", {
		name: "Client Emulator Claude CLI",
		api: "client-emulator-claude-cli" as Api,
		baseUrl: "cli://claude",
		apiKey: piLiteralConfigValue("cli"),
		models: [{
			id: "current",
			name: "Client Emulator Claude CLI (current)",
			reasoning: true,
			input: TEXT_IMAGE_INPUT,
			cost: ZERO_COST,
			contextWindow: 1000000,
			maxTokens: 64000,
		}],
		streamSimple: (model, context, options) => streamClaudeCli(model, context, options),
	});

	const codex = loadCodexConfig();
	if (codex) {
		pi.registerProvider("client-emulator-local-codex", {
			name: "Client Emulator Codex (local Codex/pi-cc-cx config)",
			baseUrl: codex.baseUrl,
			apiKey: piLiteralConfigValue(codex.apiKey),
			api: (codex.api === "pi-cc-cx-codex-responses" ? "client-emulator-codex-responses" : "openai-completions") as Api,
			models: [
				{
					id: codex.model,
					name: `Client Emulator Codex (${codex.model})`,
					reasoning: true,
					input: codex.api === "pi-cc-cx-codex-responses" ? TEXT_IMAGE_INPUT : TEXT_INPUT,
					cost: ZERO_COST,
					contextWindow: 1000000,
					maxTokens: 64000,
				},
			],
			...(codex.api === "pi-cc-cx-codex-responses"
				? { streamSimple: (model, context, options) => streamCcSwitchCodexResponses(model, context, options) }
				: {}),
		});
	}

	pi.registerCommand("pi-cc-cx-emulator-status", {
		description: "Show pi-cc-cx Claude/Codex client emulator provider status",
		handler: async (_args, ctx) => {
			const liveClaude = loadClaudeConfig() ?? claude;
			const lines = [
				liveClaude
					? `Local Claude: models=${liveClaude.models.map((model) => `client-emulator-local-claude/${model}`).join(", ")} -> ${liveClaude.baseUrl}`
					: loadDiagnostics.claude ?? "Local Claude: no ~/.claude/settings.json provider found",
				codex
					? `Local Codex: client-emulator-local-codex/${codex.model} -> ${codex.baseUrl}`
					: loadDiagnostics.codex ?? "Local Codex: no ~/.codex provider found",
				modelsJsonEmulators.length > 0
					? `models.json emulators: ${modelsJsonEmulators.map((entry) => `${entry.providerName}[${entry.modelIds.join(",")}]`).join("; ")}`
					: loadDiagnostics.modelsJson ?? "models.json emulators: none detected",
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	let reported = false;
	pi.on("session_start", (_event, ctx) => {
		if (reported) return;
		reported = true;
		const missing: string[] = [];
		if (!claude) missing.push(loadDiagnostics.claude ?? "Local Claude config was not loaded");
		if (!codex) missing.push(loadDiagnostics.codex ?? "Local Codex config was not loaded");
		if (modelsJsonEmulators.length === 0 && loadDiagnostics.modelsJson) missing.push(loadDiagnostics.modelsJson);
		if (missing.length > 0) {
			ctx.ui.notify(`pi-cc-cx client emulator status:\n${missing.join("\n")}\nRun /pi-cc-cx-emulator-status to inspect registered emulators.`, "info");
		}
	});

	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		if (message.stopReason !== "error") return;
		if (!message.provider.startsWith("client-emulator-")) return;

		const errorMessage = message.errorMessage ?? "";
		if (!errorMessage) return;
		if (errorMessage.includes("context_length_exceeded")) return;
		if (CLAUDE_OVERFLOW_NEGATIVE_PATTERNS.some((pattern) => pattern.test(errorMessage))) return;
		if (!CLAUDE_OVERFLOW_PATTERNS.some((pattern) => pattern.test(errorMessage))) return;

		return {
			message: {
				...message,
				errorMessage: `context_length_exceeded: ${errorMessage}`,
			},
		};
	});
}
