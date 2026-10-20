import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** DeepSeek API 配置：批量委派、DeepSeek 文本工位、模型网关共用（dsh 工位只借用其中的 apiKey） */
export interface DeepSeekConfig {
  apiKey: string;
  /** OpenAI 兼容端点（/chat/completions） */
  baseUrl: string;
  model: string;
  /** Anthropic 兼容端点：模型网关把 DeepSeek 驱动的 Claude Code 请求转发到这里 */
  anthropicBaseUrl: string;
  /** 经网关驱动 Claude Code 时使用的模型名 */
  anthropicModel: string;
  concurrency: number;
  maxTokens: number;
  timeoutSec: number;
  thinking: boolean;
}

export interface OfficeConfig {
  port: number;
  dataDir: string;
  cursorModel: string;
  /** 托管 Codex 运行单轮的超时（毫秒） */
  codexTurnTimeoutMs: number;
  /** 同时运行的托管回合上限（全局并发闸门），默认 3 */
  maxConcurrentRuns?: number;
  deepseek?: DeepSeekConfig;
  /** DeepSeek Harness（官方开源 dsh）启动命令；未全局安装时走 npx */
  dshCommand?: string;
}

/** 数据目录；AGENT_OFFICE_HOME 可覆盖（隔离测试实例用，不碰正在用的办公室） */
export const OFFICE_HOME = process.env.AGENT_OFFICE_HOME || join(homedir(), ".agent-office");
const CONFIG_PATH = join(OFFICE_HOME, "config.json");
/** 本地 DeepClaude（~/.deepseek-harness，非官方 dsh）的配置：办公室没配 Key 时从这里读取（只读，不复制密钥） */
const HARNESS_CONFIG_PATH = join(
  process.env.DEEPCLAUDE_HOME || join(homedir(), ".deepseek-harness"),
  "config.json",
);

export const DEFAULT_PORT = 4517;
export const DEFAULT_DSH_COMMAND = "npx -y @deepseek-ai/dsh";

export const DEEPSEEK_DEFAULTS: DeepSeekConfig = {
  apiKey: "",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  anthropicBaseUrl: "https://api.deepseek.com/anthropic",
  anthropicModel: "",
  concurrency: 16,
  maxTokens: 8192,
  timeoutSec: 180,
  thinking: false,
};

function readJson(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/** 合并 DeepSeek 配置：办公室配置 > DeepClaude 配置 > 环境变量 > 默认值 */
export function resolveDeepSeekConfig(
  office: Partial<DeepSeekConfig> | undefined,
  harness: Partial<DeepSeekConfig> | undefined = readJson(HARNESS_CONFIG_PATH).deepseek,
): DeepSeekConfig {
  const merged: DeepSeekConfig = { ...DEEPSEEK_DEFAULTS, ...(harness ?? {}), ...(office ?? {}) };
  merged.apiKey = office?.apiKey || harness?.apiKey || process.env.DEEPSEEK_API_KEY || "";
  if (!merged.anthropicModel) merged.anthropicModel = merged.model;
  return merged;
}

export function loadConfig(): OfficeConfig {
  mkdirSync(OFFICE_HOME, { recursive: true });
  const raw = readJson(CONFIG_PATH) as Partial<OfficeConfig>;
  const config: OfficeConfig = {
    port: Number(process.env.AGENT_OFFICE_PORT ?? raw.port ?? DEFAULT_PORT),
    dataDir: raw.dataDir ?? OFFICE_HOME,
    cursorModel: raw.cursorModel ?? "composer-2.5",
    codexTurnTimeoutMs: raw.codexTurnTimeoutMs ?? 10 * 60_000,
    maxConcurrentRuns: Number(process.env.AGENT_OFFICE_MAX_RUNS ?? raw.maxConcurrentRuns ?? 3),
  };
  if (!existsSync(CONFIG_PATH)) {
    writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
  }
  // 密钥不回写配置文件：运行时合并即可
  config.deepseek = resolveDeepSeekConfig(raw.deepseek);
  config.dshCommand = process.env.AGENT_OFFICE_DSH_CMD || raw.dshCommand || DEFAULT_DSH_COMMAND;
  return config;
}
