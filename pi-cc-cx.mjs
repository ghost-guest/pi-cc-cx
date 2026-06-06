#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, copyFileSync } from "node:fs";

const isWindows = process.platform === "win32";
const executableNames = isWindows ? ["pi.cmd", "pi.exe", "pi.ps1", "pi"] : ["pi"];
const pathSeparator = isWindows ? ";" : ":";

function splitPathEnv() {
	return (process.env.PATH ?? "").split(pathSeparator).filter(Boolean);
}

function findOnPath(name) {
	for (const dir of splitPathEnv()) {
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function findPiCommand() {
	for (const name of executableNames) {
		const found = findOnPath(name);
		if (found) return found;
	}
	return undefined;
}

function findPackageRootFromCli(cliPath) {
	let dir = dirname(cliPath);
	for (let i = 0; i < 8; i++) {
		const pkg = join(dir, "package.json");
		if (existsSync(pkg)) {
			try {
				const parsed = JSON.parse(readFileSync(pkg, "utf8"));
				if (parsed.name === "@earendil-works/pi-coding-agent") return dir;
			} catch {}
		}
		const next = dirname(dir);
		if (next === dir) break;
		dir = next;
	}
	return undefined;
}

function resolveScriptReference(reference, baseDir) {
	const normalized = reference.replace(/^['\"]|['\"]$/g, "");
	if (isAbsolute(normalized)) return normalized;
	return resolve(baseDir, normalized);
}

function findPackageRootFromWrapper(wrapperPath) {
	const real = realpathSync(wrapperPath);
	const direct = findPackageRootFromCli(real);
	if (direct) return direct;

	let content = "";
	try {
		content = readFileSync(real, "utf8");
	} catch {
		return undefined;
	}

	const patterns = [
		/((?:[A-Za-z]:)?[^\r\n\"']*?[\\/]@earendil-works[\\/]pi-coding-agent[\\/]dist[\\/]cli\.js)/,
		/((?:[A-Za-z]:)?[^\r\n\"']*?[\\/]node_modules[\\/]@earendil-works[\\/]pi-coding-agent[\\/]dist[\\/]cli\.js)/,
		/((?:\.\.?[\\/])?[^\r\n\"']*?@earendil-works[\\/]pi-coding-agent[\\/]dist[\\/]cli\.js)/,
	];
	for (const pattern of patterns) {
		const match = content.match(pattern);
		if (!match?.[1]) continue;
		const cliPath = resolveScriptReference(match[1], dirname(real));
		const root = findPackageRootFromCli(cliPath);
		if (root) return root;
	}
	return undefined;
}

function npmRootGlobal() {
	try {
		return execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
}

function locatePiRoot() {
	const explicit = process.env.PI_CC_CX_PI_ROOT;
	if (explicit && existsSync(join(explicit, "package.json"))) return explicit;

	const command = findPiCommand();
	if (command) {
		const root = findPackageRootFromWrapper(command);
		if (root) return root;
	}

	const npmRoot = npmRootGlobal();
	if (npmRoot) {
		const candidate = join(npmRoot, "@earendil-works", "pi-coding-agent");
		if (existsSync(join(candidate, "package.json"))) return candidate;
	}


	throw new Error(
		"Could not locate @earendil-works/pi-coding-agent. Set PI_CC_CX_PI_ROOT to the package root and retry.",
	);
}

function read(file) {
	return readFileSync(file, "utf8");
}

function write(file, text) {
	writeFileSync(file, text);
}

function backup(root, file) {
	const backupDir = join(root, ".pi-cc-cx-backup");
	mkdirSync(backupDir, { recursive: true });
	const relative = file.slice(root.length + 1).replace(/[\\/]/g, "__");
	const target = join(backupDir, relative);
	if (!existsSync(target) && existsSync(file)) copyFileSync(file, target);
}

function replaceOnce(root, file, oldText, newText) {
	backup(root, file);
	const current = read(file);
	if (current.includes(newText)) return;
	if (!current.includes(oldText)) {
		throw new Error(`Patch target not found in ${file}: ${oldText.slice(0, 120)}`);
	}
	write(file, current.replace(oldText, newText));
}

function ensureLineAfter(root, file, needle, line) {
	backup(root, file);
	const current = read(file);
	if (current.includes(line)) return;
	if (!current.includes(needle)) throw new Error(`Needle not found in ${file}: ${needle}`);
	write(file, current.replace(needle, `${needle}\n${line}`));
}

function writeFileWithBackup(root, file, content) {
	backup(root, file);
	write(file, content);
}

function patchPiAi(root, aiDist) {
	writeFileWithBackup(root, join(aiDist, "model-adapter-registry.js"), `const modelAdapterRegistry = new Map();
export function registerModelAdapter(adapter, sourceId) {
    modelAdapterRegistry.set(adapter.id, { adapter, sourceId });
}
export function getModelAdapter(model) {
    for (const { adapter } of modelAdapterRegistry.values()) {
        if (adapter.match(model)) return adapter;
    }
    return undefined;
}
export function unregisterModelAdapter(id) {
    modelAdapterRegistry.delete(id);
}
export function unregisterModelAdapters(sourceId) {
    for (const [id, entry] of modelAdapterRegistry.entries()) {
        if (entry.sourceId === sourceId) modelAdapterRegistry.delete(id);
    }
}
export function clearModelAdapters() {
    modelAdapterRegistry.clear();
}
//# sourceMappingURL=model-adapter-registry.js.map
`);
	writeFileWithBackup(root, join(aiDist, "model-adapter-registry.d.ts"), `import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "./types.ts";
export type ModelAdapterNext = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
export interface ModelAdapter {
    id: string;
    match: (model: Model<Api>) => boolean;
    streamSimple: (model: Model<Api>, context: Context, options: SimpleStreamOptions | undefined, next: ModelAdapterNext) => AssistantMessageEventStream;
}
export declare function registerModelAdapter(adapter: ModelAdapter, sourceId?: string): void;
export declare function getModelAdapter(model: Model<Api>): ModelAdapter | undefined;
export declare function unregisterModelAdapter(id: string): void;
export declare function unregisterModelAdapters(sourceId: string): void;
export declare function clearModelAdapters(): void;
`);

	replaceOnce(root, join(aiDist, "stream.js"),
		`import { getApiProvider } from "./api-registry.js";`,
		`import { getApiProvider } from "./api-registry.js";\nimport { getModelAdapter } from "./model-adapter-registry.js";`);
	replaceOnce(root, join(aiDist, "stream.js"),
		`export function streamSimple(model, context, options) {\n    const provider = resolveApiProvider(model.api);\n    return provider.streamSimple(model, context, withEnvApiKey(model, options));\n}`,
		`export function streamSimple(model, context, options) {\n    const streamWithProvider = (nextModel, nextContext, nextOptions) => {\n        const provider = resolveApiProvider(nextModel.api);\n        return provider.streamSimple(nextModel, nextContext, withEnvApiKey(nextModel, nextOptions));\n    };\n    const adapter = getModelAdapter(model);\n    if (adapter) {\n        return adapter.streamSimple(model, context, options, streamWithProvider);\n    }\n    return streamWithProvider(model, context, options);\n}`);

	ensureLineAfter(root, join(aiDist, "index.js"), `export * from "./images-api-registry.js";`, `export * from "./model-adapter-registry.js";`);
	const indexDts = join(aiDist, "index.d.ts");
	if (read(indexDts).includes(`export * from "./images-api-registry.ts";`)) {
		ensureLineAfter(root, indexDts, `export * from "./images-api-registry.ts";`, `export * from "./model-adapter-registry.ts";`);
	} else {
		ensureLineAfter(root, indexDts, `export * from "./images-api-registry.js";`, `export * from "./model-adapter-registry.js";`);
	}

	const typesDts = join(aiDist, "types.d.ts");
	backup(root, typesDts);
	let types = read(typesDts);
	if (!types.includes("export type ModelSource")) {
		types = types.replace(`export interface Model<TApi extends Api> {`, `export type ModelSource = "builtin" | "models.json" | "extension";\nexport interface Model<TApi extends Api> {`);
	}
	if (!types.includes("source?: ModelSource;")) {
		types = types.replace(`    provider: Provider;\n    baseUrl: string;`, `    provider: Provider;\n    /** Where this model definition or override came from. */\n    source?: ModelSource;\n    baseUrl: string;`);
	}
	write(typesDts, types);
}

function patchCodingAgent(root, caDist) {
	const loader = join(caDist, "core", "extensions", "loader.js");
	replaceOnce(root, loader,
		`        pendingProviderRegistrations: [],\n        assertActive,`,
		`        pendingProviderRegistrations: [],\n        pendingModelAdapterRegistrations: [],\n        assertActive,`);
	replaceOnce(root, loader,
		`        unregisterProvider: (name) => {\n            runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);\n        },`,
		`        unregisterProvider: (name) => {\n            runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);\n        },\n        registerModelAdapter: (adapter, extensionPath = "<unknown>") => {\n            runtime.pendingModelAdapterRegistrations.push({ adapter, extensionPath });\n        },\n        unregisterModelAdapter: (id) => {\n            runtime.pendingModelAdapterRegistrations = runtime.pendingModelAdapterRegistrations.filter((r) => r.adapter.id !== id);\n        },`);
	replaceOnce(root, loader,
		`        unregisterProvider(name) {\n            runtime.assertActive();\n            runtime.unregisterProvider(name, extension.path);\n        },\n        events: eventBus,`,
		`        unregisterProvider(name) {\n            runtime.assertActive();\n            runtime.unregisterProvider(name, extension.path);\n        },\n        registerModelAdapter(adapter) {\n            runtime.assertActive();\n            runtime.registerModelAdapter(adapter, extension.path);\n        },\n        unregisterModelAdapter(id) {\n            runtime.assertActive();\n            runtime.unregisterModelAdapter(id, extension.path);\n        },\n        events: eventBus,`);

	const runner = join(caDist, "core", "extensions", "runner.js");
	replaceOnce(root, runner,
		`import { theme } from "../../modes/interactive/theme/theme.js";`,
		`import { registerModelAdapter, unregisterModelAdapter } from "@earendil-works/pi-ai";\nimport { theme } from "../../modes/interactive/theme/theme.js";`);
	replaceOnce(root, runner,
		`        this.runtime.pendingProviderRegistrations = [];\n        // From this point on, provider registration/unregistration takes effect immediately\n        // without requiring a /reload.`,
		`        this.runtime.pendingProviderRegistrations = [];\n        for (const { adapter, extensionPath } of this.runtime.pendingModelAdapterRegistrations) {\n            try {\n                registerModelAdapter(adapter, extensionPath);\n            }\n            catch (err) {\n                this.emitError({\n                    extensionPath,\n                    event: "register_model_adapter",\n                    error: err instanceof Error ? err.message : String(err),\n                    stack: err instanceof Error ? err.stack : undefined,\n                });\n            }\n        }\n        this.runtime.pendingModelAdapterRegistrations = [];\n        // From this point on, provider and model adapter registration/unregistration takes effect immediately\n        // without requiring a /reload.`);
	replaceOnce(root, runner,
		`        this.runtime.unregisterProvider = (name) => {\n            if (providerActions?.unregisterProvider) {\n                providerActions.unregisterProvider(name);\n                return;\n            }\n            this.modelRegistry.unregisterProvider(name);\n        };`,
		`        this.runtime.unregisterProvider = (name) => {\n            if (providerActions?.unregisterProvider) {\n                providerActions.unregisterProvider(name);\n                return;\n            }\n            this.modelRegistry.unregisterProvider(name);\n        };\n        this.runtime.registerModelAdapter = (adapter, extensionPath = "<unknown>") => {\n            registerModelAdapter(adapter, extensionPath);\n        };\n        this.runtime.unregisterModelAdapter = (id) => {\n            unregisterModelAdapter(id);\n        };`);

	const registry = join(caDist, "core", "model-registry.js");
	replaceOnce(root, registry, `                let model = m;`, `                let model = { ...m, source: "builtin" };`);
	replaceOnce(root, registry,
		`                        ...model,\n                        baseUrl: providerOverride.baseUrl ?? model.baseUrl,`,
		`                        ...model,\n                        source: "models.json",\n                        baseUrl: providerOverride.baseUrl ?? model.baseUrl,`);
	replaceOnce(root, registry,
		`                if (modelOverride) {\n                    model = applyModelOverride(model, modelOverride);\n                }`,
		`                if (modelOverride) {\n                    model = { ...applyModelOverride(model, modelOverride), source: "models.json" };\n                }`);
	replaceOnce(root, registry,
		`                    api: api,\n                    provider: providerName,\n                    baseUrl,`,
		`                    api: api,\n                    provider: providerName,\n                    source: "models.json",\n                    baseUrl,`);
	replaceOnce(root, registry,
		`                    api: api,\n                    provider: providerName,\n                    baseUrl: modelDef.baseUrl ?? config.baseUrl,`,
		`                    api: api,\n                    provider: providerName,\n                    source: "extension",\n                    baseUrl: modelDef.baseUrl ?? config.baseUrl,`);

	// Type declarations for extension authors/editors. Runtime does not require these,
	// but patched global installs should expose the API consistently.
	const extTypes = join(caDist, "core", "extensions", "types.d.ts");
	if (existsSync(extTypes)) {
		backup(root, extTypes);
		let text = read(extTypes);
		if (!text.includes("registerModelAdapter(adapter")) {
			text = text.replace(
				`    unregisterProvider(name: string): void;`,
				`    unregisterProvider(name: string): void;\n    registerModelAdapter(adapter: import(\"@earendil-works/pi-ai\").ModelAdapter): void;\n    unregisterModelAdapter(id: string): void;`,
			);
			text = text.replace(
				`    unregisterProvider: (name: string, extensionPath?: string) => void;`,
				`    unregisterProvider: (name: string, extensionPath?: string) => void;\n    registerModelAdapter: (adapter: import(\"@earendil-works/pi-ai\").ModelAdapter, extensionPath?: string) => void;\n    unregisterModelAdapter: (id: string, extensionPath?: string) => void;`,
			);
		}
		write(extTypes, text);
	}
}

function writeExtensions() {
	const extDir = join(homedir(), ".pi", "agent", "extensions");
	mkdirSync(extDir, { recursive: true });
	write(join(extDir, "pi-cc-cx.ts"), `import type { Api, Context, Model, ModelAdapterNext, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type AdapterKind = "claude" | "codex";
type OpenAICompletionsCompat = NonNullable<Model<"openai-completions">["compat"]>;

const CLAUDE_PATTERNS = ["claude", "sonnet", "opus", "haiku"];
const CODEX_PATTERNS = ["codex", "gpt", "o1", "o3", "o4", "o5"];

function classifyModel(model: Model<Api>): AdapterKind | undefined {
	const api = model.api;
	if (api === "anthropic-messages") return "claude";
	if (api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses") return "codex";
	const searchable = \`${"${model.provider} ${model.id} ${model.name}"}\`.toLowerCase();
	if (CLAUDE_PATTERNS.some((pattern) => searchable.includes(pattern))) return "claude";
	if (CODEX_PATTERNS.some((pattern) => searchable.includes(pattern))) return "codex";
	return undefined;
}

function withOpenAICompletionsCompat(model: Model<Api>, compat: OpenAICompletionsCompat): Model<Api> {
	return { ...model, compat: { ...(model.compat as OpenAICompletionsCompat | undefined), ...compat } };
}

function adaptModel(model: Model<Api>, kind: AdapterKind): Model<Api> {
	if (model.api !== "openai-completions") return model;
	if (kind === "claude") {
		return withOpenAICompletionsCompat(model, {
			cacheControlFormat: "anthropic",
			supportsDeveloperRole: false,
			supportsStrictMode: false,
		});
	}
	return withOpenAICompletionsCompat(model, {
		supportsDeveloperRole: true,
		supportsReasoningEffort: true,
		thinkingFormat: "openai",
		supportsStrictMode: true,
	});
}

function adaptedOptions(options: SimpleStreamOptions | undefined, kind: AdapterKind): SimpleStreamOptions | undefined {
	return { ...options, metadata: { ...options?.metadata, piCcCx: { kind, mode: "safe-semantic" } } };
}

export default function piCcCx(pi: ExtensionAPI): void {
	pi.registerModelAdapter({
		id: "pi-cc-cx",
		match: (model: Model<Api>) => model.source === "models.json" && classifyModel(model) !== undefined,
		streamSimple: (model: Model<Api>, context: Context, options: SimpleStreamOptions | undefined, next: ModelAdapterNext) => {
			const kind = classifyModel(model);
			if (!kind) return next(model, context, options);
			return next(adaptModel(model, kind), context, adaptedOptions(options, kind));
		},
	});
}
`);
	write(join(extDir, "pi-cc-cx-command.ts"), `import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function piCcCxCommand(pi: ExtensionAPI): void {
	pi.registerCommand("pi-cc-cx", {
		description: "Re-apply pi-cc-cx to the global pi installation after pi update.",
		handler: async (_args, ctx) => {
			const script = join(homedir(), ".pi", "agent", "bin", "pi-cc-cx.mjs");
			const result = await ctx.exec(process.execPath, [script]);
			if (result.exitCode === 0) {
				ctx.ui.notify(result.stdout.trim() || "pi-cc-cx applied.", "info");
				return;
			}
			ctx.ui.notify(\`pi-cc-cx failed: \${result.stderr || result.stdout}\`, "error");
		},
	});
}
`);
}

function ensureWrappers(scriptPath) {
	const binDir = dirname(scriptPath);
	write(join(binDir, "pi-cc-cx"), `#!/usr/bin/env sh
exec node "$HOME/.pi/agent/bin/pi-cc-cx.mjs" "$@"
`);
	write(join(binDir, "pi-cc-cx.cmd"), `@echo off
node "%USERPROFILE%\\.pi\\agent\\bin\\pi-cc-cx.mjs" %*
`);
}

const root = locatePiRoot();
const packageRequire = createRequire(join(root, "package.json"));
const nestedAiDist = join(root, "node_modules", "@earendil-works", "pi-ai", "dist");
const aiDist = existsSync(join(nestedAiDist, "stream.js"))
	? nestedAiDist
	: dirname(packageRequire.resolve("@earendil-works/pi-ai/dist/index.js"));
const caDist = join(root, "dist");
if (!existsSync(join(aiDist, "stream.js"))) throw new Error(`pi-ai dist not found: ${aiDist}`);
if (!existsSync(join(caDist, "core", "model-registry.js"))) throw new Error(`pi-coding-agent dist not found: ${caDist}`);

patchPiAi(root, aiDist);
patchCodingAgent(root, caDist);
writeExtensions();
ensureWrappers(fileURLToPath(import.meta.url));

const version = JSON.parse(read(join(root, "package.json"))).version;
console.log(`pi-cc-cx applied to ${root}`);
console.log(`pi version: ${version}`);
console.log(`extensions: ${join(homedir(), ".pi", "agent", "extensions")}`);
