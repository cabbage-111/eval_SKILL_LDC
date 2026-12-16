#!/usr/bin/env node
/**
 * 把 case.yaml 里的断言导出成 JSON，供 Python 侧的台账构建器消费。
 *
 * 为什么不让 Python 直接读 YAML：
 *   1. python 环境的 pyyaml 不是必然存在，而 node_modules 里已经有 js-yaml；
 *   2. 断言的 refs 结构（file / section / quote）是归因的唯一来源，导出后要冻结成快照，
 *      免得台账随 case.yaml 变动而漂。
 *
 * 输出位置默认按 skill 名落到 part4/config/<skill>/assertions.json，
 * 和 cli 的默认解析一致；换 skill 只换 --skill，不用改命令结构。
 *
 * 用法：
 *   node part4/tools/export-assertions.mjs --pack <case 包目录> --skill <skill 目录名>
 *   node part4/tools/export-assertions.mjs --pack <dir> --skill <name> --out <json>
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const PART4 = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function parseArgs(argv) {
  const args = { pack: "eval/cases", skill: undefined, out: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 缺少参数值`);
      return v;
    };
    switch (a) {
      case "--pack": args.pack = next(); break;
      case "--skill": args.skill = next(); break;
      case "--out": args.out = next(); break;
      case "-h":
      case "--help":
        process.stdout.write("node part4/tools/export-assertions.mjs --pack <dir> [--skill <name>] [--out <json>]\n");
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${a}`);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const casePath = path.resolve(args.pack, "case.yaml");
  const doc = yaml.load(readFileSync(casePath, "utf-8"));
  const cases = doc?.static_cases ?? [];
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error(`${casePath} 里没有 static_cases`);
  }

  const skill = args.skill ?? path.basename(path.resolve(args.pack));
  const out = args.out ?? path.join(PART4, "config", skill, "assertions.json");

  const payload = {
    generated_from: casePath,
    skill,
    cases: cases.map((c) => ({
      id: String(c.id),
      prompt: c.prompt ?? "",
      assertions: (c.assertions ?? []).map((a, i) => ({
        index: i,
        // 新版 case.yaml 用 {label, text, refs}；旧版是纯字符串，这里一并兼容。
        label: typeof a === "string" ? `a${i + 1}` : a.label ?? `a${i + 1}`,
        text: typeof a === "string" ? a : a.text ?? "",
        refs: typeof a === "string" ? [] : a.refs ?? [],
      })),
    })),
  };

  mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  writeFileSync(path.resolve(out), `${JSON.stringify(payload, null, 2)}\n`, "utf-8");

  const nAssert = payload.cases.reduce((n, c) => n + c.assertions.length, 0);
  const withRefs = payload.cases.reduce(
    (n, c) => n + c.assertions.filter((a) => a.refs.length > 0).length,
    0
  );
  process.stdout.write(
    `${out}\n  ${payload.cases.length} 个 case，${nAssert} 条断言，${withRefs} 条带 refs\n`
  );
}

main();
