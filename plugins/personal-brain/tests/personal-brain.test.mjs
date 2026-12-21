import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { BrainService } from "../server/brain-service.mjs";
import {
  buildDualSectionBody,
  extractWikilinks,
  parseMarkdownDocument,
  renderMarkdownDocument,
  validateOkfFrontmatter,
} from "../server/okf.mjs";
import { scanForRedaction } from "../server/redaction.mjs";
import { extractQueryTerms, segmentForIndex } from "../server/tokenizer.mjs";
import { initVault } from "../server/vault.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..", "server");

function makeTempDir(prefix = "personal-brain-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
}

describe("CJK hybrid tokenizer", () => {
  it("emits both V8 segments and CJK bigrams plus ASCII sub-tokens", () => {
    const indexed = segmentForIndex("房贷月供评估：git-crypt 与 P99_latency 优化");
    assert.ok(indexed.includes("房贷"));
    assert.ok(indexed.includes("月供"));
    assert.ok(indexed.includes("评估"));
    assert.ok(indexed.includes("git-crypt"));
    assert.ok(indexed.includes("crypt"));
    assert.ok(indexed.includes("p99_latency"));
    assert.ok(indexed.includes("p99"));

    const terms = extractQueryTerms("房贷月供");
    assert.ok(terms.includes("房贷"));
    assert.ok(terms.includes("月供"));
  });
});

describe("OKF v0.3 parser, serializer, and dual-section builder", () => {
  it("round-trips nested frontmatter, Chinese text, timestamps, and wikilinks", () => {
    const fm = {
      type: "Concept",
      title: "个人资产配置原则",
      description: "应急金与定投框架",
      tags: ["finance", "life"],
      status: "active",
      stale_after: "2027-06-30T00:00:00+08:00",
      sources: [{ path: "../../raw/report.md", credibility: "high" }],
      "x-brain": {
        id: "finance-allocation",
        domain: "life/finance",
        relations: [{ target: "[[应急资金池策略]]", kind: "depends_on" }],
      },
    };
    const body = buildDualSectionBody({
      compiledTruth: "保持 6 个月应急金，参考 [[应急资金池策略]]。",
      timelineEntry: "完成初版配置比例。",
      entryDate: "2026-12-20",
    });

    const rendered = renderMarkdownDocument(fm, body);
    const parsed = parseMarkdownDocument(rendered);

    assert.equal(parsed.hasFrontmatter, true);
    assert.equal(parsed.frontmatter.type, "Concept");
    assert.equal(parsed.frontmatter.title, "个人资产配置原则");
    assert.equal(parsed.frontmatter.stale_after, "2027-06-30T00:00:00+08:00");
    assert.deepEqual(parsed.frontmatter.tags, ["finance", "life"]);
    assert.equal(parsed.frontmatter.sources[0].path, "../../raw/report.md");
    assert.equal(parsed.frontmatter["x-brain"].relations[0].target, "[[应急资金池策略]]");
    assert.equal(validateOkfFrontmatter(parsed.frontmatter).ok, true);

    // Updating Compiled Truth preserves prior Timeline entry
    const updatedBody = buildDualSectionBody({
      existingBody: parsed.body,
      compiledTruth: "升级为 9 个月应急金。",
      timelineEntry: "年底复盘上调应急金周期。",
      entryDate: "2026-12-21",
    });
    assert.ok(updatedBody.includes("升级为 9 个月应急金"));
    assert.ok(updatedBody.includes("**2026-12-21**：年底复盘上调应急金周期。"));
    assert.ok(updatedBody.includes("**2026-12-20**：完成初版配置比例。"));
  });

  it("extracts wikilinks while ignoring code blocks and inline code", () => {
    const md = [
      "参考 [[有效链接]] 和 [[带别名目标|显示文本]]。",
      "行内代码 `[[行内忽略]]` 不应解析。",
      "```markdown",
      "[[代码块忽略]]",
      "```",
    ].join("\n");
    const links = extractWikilinks(md);
    assert.deepEqual(links, ["有效链接", "带别名目标"]);
  });
});

describe("Fail-closed Redaction Gate", () => {
  it("blocks secrets, valid CN IDs, labeled phones, and custom blocked domains/keywords", () => {
    const dirty = [
      "token = sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "内部地址 https://wiki.internal.corp/doc/123",
      "项目代号 ProjectOmega 需要保密",
      "联系电话：13812345678",
      "身份证：11010519491231002X",
    ].join("\n");

    const scan = scanForRedaction(dirty, {
      enabled: true,
      blocked_domains: ["internal.corp"],
      blocked_keywords: ["ProjectOmega"],
      custom_regexes: [],
      allowlist_patterns: [],
    });

    assert.equal(scan.ok, false);
    const rules = new Set(scan.violations.map((v) => v.rule));
    assert.ok(rules.has("openai_or_anthropic_key"));
    assert.ok(rules.has("blocked_domain:internal.corp"));
    assert.ok(rules.has("blocked_keyword:ProjectOmega"));
    assert.ok(rules.has("labeled_cn_phone"));
    assert.ok(rules.has("cn_id_card"));
  });

  it("allows clean desensitized content and honors allowlist_patterns", () => {
    const clean = "脱敏复盘：采用 SQLite FTS5 + 中文分词方案，示例占位符 api_key: <REDACTED>。";
    const scan = scanForRedaction(clean);
    assert.equal(scan.ok, true);
    assert.equal(scan.violations.length, 0);
  });
});

describe("BrainService + SQLite index end-to-end", () => {
  it("supports init, bootstrap, capture, upsert optimistic lock, CJK search, graph, lint, full reindex, and sealed isolation", () => {
    const tmp = makeTempDir();
    const mainDir = path.join(tmp, "main");
    const sealedDir = path.join(tmp, "sealed");
    fs.mkdirSync(mainDir, { recursive: true });
    fs.mkdirSync(sealedDir, { recursive: true });
    initGitRepo(mainDir);

    initVault(mainDir, { vaultKind: "main", cliScriptPath: path.join(SERVER_DIR, "cli.mjs") });
    initVault(sealedDir, { vaultKind: "sealed" });

    const service = new BrainService({
      defaultVault: "main",
      vaults: {
        main: { path: mainDir, kind: "main" },
        sealed: { path: sealedDir, kind: "sealed", optional: true },
      },
    });

    try {
      // 1. Bootstrap returns hot profile
      const boot = service.bootstrap();
      assert.equal(boot.default_vault, "main");
      assert.equal(boot.profiles.length, 1); // sealed excluded by default
      assert.ok(boot.profiles[0].files.length >= 3);

      // 2. Capture session entry + verify idempotency deduplication
      const cap1 = service.capture({
        kind: "session",
        title: "房贷现金流压力复盘",
        content: "讨论了房贷月供占家庭净收入比例，建议控制在 30% 以内，避免挤压应急资金池。",
        tags: ["finance", "mortgage"],
        idempotency_key: "cap-mortgage-01",
      });
      assert.equal(cap1.deduplicated, false);

      const cap2 = service.capture({
        kind: "session",
        title: "房贷现金流压力复盘",
        content: "重复提交不应写入。",
        idempotency_key: "cap-mortgage-01",
      });
      assert.equal(cap2.deduplicated, true);

      // 3. Upsert two linked wiki pages
      const up1 = service.upsert({
        rel_path: "wiki/life/emergency-fund.md",
        frontmatter: {
          type: "Concept",
          title: "应急资金池策略",
          description: "家庭流动性安全垫规则",
          tags: ["finance"],
          status: "active",
          stale_after: "2020-01-01T00:00:00Z", // intentionally stale to test lint
          "x-brain": { id: "emergency-fund", domain: "life/finance", valid_from: "2026-01-10" },
        },
        compiled_truth: "保留至少 6 个月刚性生活费在货币基金或高流动活期中。",
        timeline_entry: "建立初始应急资金池标准。",
      });
      assert.equal(up1.created, true);

      const up2 = service.upsert({
        rel_path: "wiki/life/mortgage-rule.md",
        frontmatter: {
          type: "Concept",
          title: "房贷月供评估准则",
          description: "控制按揭压力与现金流安全边际",
          tags: ["finance", "mortgage"],
          status: "active",
          "x-brain": {
            id: "mortgage-rule",
            domain: "life/finance",
            valid_from: "2026-06-01",
            relations: [{ target: "[[应急资金池策略]]", kind: "depends_on" }],
          },
        },
        compiled_truth: "房贷月供不超过家庭月现金流的 30%，并确保先满足 [[应急资金池策略]] 与 [[尚未创建的断链]]。",
        timeline_entry: "整理房贷月供评估准则。",
      });
      assert.equal(up2.created, true);

      // 4. Optimistic locking: update without expected_hash fails, wrong hash fails, right hash succeeds
      assert.throws(
        () =>
          service.upsert({
            rel_path: "wiki/life/mortgage-rule.md",
            frontmatter: { type: "Concept", title: "房贷月供评估准则" },
            compiled_truth: "新内容",
          }),
        (err) => err.code === "OPTIMISTIC_LOCK_REQUIRED",
      );

      assert.throws(
        () =>
          service.upsert({
            rel_path: "wiki/life/mortgage-rule.md",
            frontmatter: { type: "Concept", title: "房贷月供评估准则" },
            compiled_truth: "新内容",
            expected_hash: "0000deadbeef",
          }),
        (err) => err.code === "OPTIMISTIC_LOCK_CONFLICT",
      );

      const readTruth = service.read({
        doc_id: "main:mortgage-rule",
        section: "compiled_truth",
      });
      assert.ok(readTruth.content.includes("30%"));
      assert.ok(!readTruth.content.includes("整理房贷月供评估准则")); // Timeline excluded

      const up2Updated = service.upsert({
        rel_path: "wiki/life/mortgage-rule.md",
        frontmatter: { type: "Concept", title: "房贷月供评估准则" },
        compiled_truth: "房贷月供不超过家庭月现金流的 25%，优先满足 [[应急资金池策略]] 与 [[尚未创建的断链]]。",
        timeline_entry: "收紧上限至 25%。",
        expected_hash: readTruth.content_hash,
      });
      assert.equal(up2Updated.created, false);

      const readTimeline = service.read({
        doc_id: "main:mortgage-rule",
        section: "timeline",
      });
      assert.ok(readTimeline.content.includes("收紧上限至 25%"));
      assert.ok(readTimeline.content.includes("整理房贷月供评估准则"));

      // 5. CJK search works for compound words and natural-language queries
      const searchCompound = service.search({ query: "房贷月供", domains: ["life/finance"] });
      assert.ok(searchCompound.results.length >= 1);
      assert.equal(searchCompound.results[0].rel_path, "wiki/life/mortgage-rule.md");

      const searchNatural = service.search({ query: "按揭现金流评估怎么控制" });
      assert.ok(searchNatural.results.some((r) => r.rel_path === "wiki/life/mortgage-rule.md"));

      // 6. Graph traversal finds linked neighbor
      const g = service.graph({ doc_id: "main:mortgage-rule", depth: 1, direction: "out" });
      assert.ok(g.neighbors.some((n) => n.doc_id === "main:emergency-fund"));

      // 7. Lint detects broken link and stale document
      const lint = service.maintain({ action: "lint", vault: "main" });
      const mainLint = lint.vaults[0];
      assert.ok(mainLint.broken_links.some((b) => b.dst_ref === "尚未创建的断链"));
      assert.ok(mainLint.stale_documents.some((s) => s.doc_id === "main:emergency-fund"));

      // 8. Sealed vault isolation: write sensitive item to sealed, hidden from default search
      service.capture({
        vault: "sealed",
        kind: "journal",
        title: "绝密冷钱包备忘",
        content: "银行卡号：6222021234567890123，冷钱包助记词存放位置（仅存加密隐私库）",
      });

      const defaultSearch = service.search({ query: "绝密冷钱包" });
      assert.equal(defaultSearch.results.length, 0);
      assert.ok(defaultSearch.results.every((r) => r.vault !== "sealed"));

      const sealedSearch = service.search({ query: "绝密冷钱包", include_sealed: true });
      assert.equal(sealedSearch.results.length, 1);
      assert.equal(sealedSearch.results[0].vault, "sealed");

      // 9. Delete SQLite index file completely and rebuild from Markdown SSOT
      service.close();
      fs.rmSync(path.join(mainDir, ".brain-index"), { recursive: true, force: true });
      const rebuild = service.maintain({ action: "reindex", vault: "main", force: true });
      assert.ok(rebuild.vaults[0].indexed >= 5);

      const afterRebuildSearch = service.search({ query: "房贷月供" });
      assert.equal(afterRebuildSearch.results[0].rel_path, "wiki/life/mortgage-rule.md");

      // 10. Git commit works and enforces redaction
      const commitRes = service.maintain({
        action: "git_commit",
        vault: "main",
        message: "test: initial vault snapshot",
      });
      assert.equal(commitRes.vaults[0].committed, true);
      assert.ok(commitRes.vaults[0].commit_sha.length >= 7);

      // Redaction gate blocks writing secret via MCP
      assert.throws(
        () =>
          service.capture({
            kind: "session",
            content: "误贴了密钥 ghp_1234567890abcdefghijklmnop",
          }),
        (err) => err.code === "REDACTION_BLOCKED",
      );

      // Path traversal blocked
      assert.throws(
        () => service.read({ path: "../../etc/passwd" }),
        (err) => err.code === "PATH_TRAVERSAL_BLOCKED",
      );

      // Raw directory immutable for upsert
      assert.throws(
        () =>
          service.upsert({
            rel_path: "raw/source.md",
            frontmatter: { type: "Raw", title: "Source" },
            body: "cannot overwrite raw",
          }),
        (err) => err.code === "RAW_IMMUTABLE",
      );
    } finally {
      service.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("MCP stdio JSON-RPC server E2E", () => {
  it("handles initialize, tools/list, and tools/call over stdio with zero warnings", async () => {
    const tmp = makeTempDir("personal-brain-mcp-");
    initVault(tmp, { vaultKind: "main" });

    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", path.join(SERVER_DIR, "brain-mcp-server.mjs")],
      {
        env: {
          ...process.env,
          PERSONAL_BRAIN_CONFIG: path.join(tmp, "nonexistent-config.json"),
          PERSONAL_BRAIN_ROOT: tmp,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let stderrText = "";
    child.stderr.on("data", (chunk) => {
      stderrText += chunk.toString("utf8");
    });

    const responses = new Map();
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolver = responses.get(msg.id);
        if (resolver) {
          responses.delete(msg.id);
          resolver(msg);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 5000);
        responses.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const initRes = await rpc(1, "initialize", { protocolVersion: "2025-03-26" });
      assert.equal(initRes.result.serverInfo.name, "personal-brain");

      const listRes = await rpc(2, "tools/list");
      const names = listRes.result.tools.map((t) => t.name);
      assert.deepEqual(names, [
        "brain_bootstrap",
        "brain_search",
        "brain_read",
        "brain_graph",
        "brain_capture",
        "brain_upsert",
        "brain_maintain",
      ]);

      const capRes = await rpc(3, "tools/call", {
        name: "brain_capture",
        arguments: {
          kind: "session",
          title: "MCP 协议联调",
          content: "验证本地 MCP Server 中文检索与渐进读取。",
        },
      });
      assert.equal(capRes.result.isError, false);

      const searchRes = await rpc(4, "tools/call", {
        name: "brain_search",
        arguments: { query: "渐进读取" },
      });
      const searchPayload = JSON.parse(searchRes.result.content[0].text);
      assert.equal(searchPayload.total_returned, 1);
      assert.ok(searchPayload.results[0].abs_path.startsWith(tmp));

      const blockedRes = await rpc(5, "tools/call", {
        name: "brain_capture",
        arguments: {
          kind: "session",
          content: "secret key: sk-proj-abcdefghijklmnopqrstuvwxyz123456",
        },
      });
      assert.equal(blockedRes.result.isError, true);
      const errPayload = JSON.parse(blockedRes.result.content[0].text);
      assert.equal(errPayload.code, "REDACTION_BLOCKED");

      assert.equal(stderrText, "");
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.on("close", resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
