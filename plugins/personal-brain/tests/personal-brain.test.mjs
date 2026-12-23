import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { BrainService } from "../server/brain-service.mjs";
import { findVaultFromCwd, loadBrainConfig, saveBrainConfig } from "../server/config.mjs";
import {
  buildDualSectionBody,
  extractWikilinks,
  parseMarkdownDocument,
  renderMarkdownDocument,
  validateOkfFrontmatter,
} from "../server/okf.mjs";
import { loadRedactionConfig, scanForRedaction } from "../server/redaction.mjs";
import { extractQueryTerms, segmentForIndex } from "../server/tokenizer.mjs";
import {
  VAULT_TEMPLATE_VERSION,
  checkStagedForRedaction,
  getVaultTemplateStatus,
  initVault,
  upgradeVault,
} from "../server/vault.mjs";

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

  it("parses inline flow mappings and flow sequences of mappings without silent corruption", () => {
    const raw = [
      "---",
      "type: Concept",
      "title: Flow YAML Test",
      'sources: [{ path: "../../raw/a.md", credibility: high }, { path: "../../raw/b.md", credibility: medium }]',
      'x-brain: { id: flow-test, domain: tech, tags: [a, b], relations: [{ target: "[[目标页]]", kind: depends_on }] }',
      "---",
      "",
      "## Compiled Truth",
      "Body text.",
    ].join("\n");

    const parsed = parseMarkdownDocument(raw);
    assert.equal(parsed.frontmatter["x-brain"].id, "flow-test");
    assert.equal(parsed.frontmatter["x-brain"].domain, "tech");
    assert.deepEqual(parsed.frontmatter["x-brain"].tags, ["a", "b"]);
    assert.equal(parsed.frontmatter["x-brain"].relations[0].target, "[[目标页]]");
    assert.equal(parsed.frontmatter.sources.length, 2);
    assert.equal(parsed.frontmatter.sources[0].path, "../../raw/a.md");
    assert.equal(parsed.frontmatter.sources[1].credibility, "medium");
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

  it("allows clean desensitized content and honors allowlist_patterns without whole-line bypass", () => {
    const clean = "脱敏复盘：采用 SQLite FTS5 + 中文分词方案，示例占位符 api_key: <REDACTED>，Bearer <token>。";
    const scan = scanForRedaction(clean);
    assert.equal(scan.ok, true);
    assert.equal(scan.violations.length, 0);

    // An allowlisted handle on the same line must NEVER bypass another violation on that line
    const mixedLine = "由 @selfhandle 记录的内部链接 https://internal.corp/doc/1";
    const mixedScan = scanForRedaction(mixedLine, {
      enabled: true,
      blocked_domains: ["internal.corp"],
      blocked_repos: [],
      blocked_people: [],
      blocked_keywords: [],
      custom_regexes: [{ name: "at_mention", pattern: "@[A-Za-z0-9_]+", flags: "gi" }],
      allowlist_patterns: ["@selfhandle"],
    });
    assert.equal(mixedScan.ok, false);
    const rules = new Set(mixedScan.violations.map((v) => v.rule));
    assert.equal(rules.has("at_mention"), false);
    assert.equal(rules.has("blocked_domain:internal.corp"), true);
  });

  it("blocks JWT/Bearer/URL credentials, blocked_repos, and word-bounded blocked_people", () => {
    const dirty = [
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "jwt = eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
      "repo = https://alice:supersecret@git.example.org/org/repo.git",
      "clone org/private-service from internal host",
      "review by 张三 and @alice (not malice)",
    ].join("\n");

    const scan = scanForRedaction(dirty, {
      enabled: true,
      blocked_domains: [],
      blocked_repos: ["org/private-service"],
      blocked_people: ["张三", "alice"],
      blocked_keywords: [],
      custom_regexes: [],
      allowlist_patterns: [],
    });
    assert.equal(scan.ok, false);
    const rules = new Set(scan.violations.map((v) => v.rule));
    assert.ok(rules.has("bearer_token"));
    assert.ok(rules.has("jwt_token"));
    assert.ok(rules.has("url_embedded_credentials"));
    assert.ok(rules.has("blocked_repo:org/private-service"));
    assert.ok(rules.has("blocked_person:张三"));
    assert.ok(rules.has("blocked_person:alice"));

    // ASCII person boundary avoids matching unrelated words like "malice"
    const cleanWord = scanForRedaction("avoid malice in security models", {
      enabled: true,
      blocked_people: ["alice"],
    });
    assert.equal(cleanWord.ok, true);
  });

  it("handles non-global custom regexes without hanging and merges untracked redaction.local.json", () => {
    const tmp = makeTempDir("personal-brain-redact-");
    try {
      initVault(tmp, { vaultKind: "main" });
      fs.writeFileSync(
        path.join(tmp, ".brain", "redaction.local.json"),
        JSON.stringify({
          blocked_repos: ["corp-org/secret-repo"],
          blocked_people: ["李四"],
          blocked_keywords: ["LocalSecretCodename"],
          custom_regexes: [{ name: "non_global_rule", pattern: "SECRET-[0-9]+", flags: "i" }],
        }),
        "utf8",
      );
      const cfg = loadRedactionConfig(tmp, "main");
      const scan = scanForRedaction(
        "命中 LocalSecretCodename、corp-org/secret-repo、李四 与 secret-999",
        cfg,
      );
      assert.equal(scan.ok, false);
      const rules = new Set(scan.violations.map((v) => v.rule));
      assert.ok(rules.has("blocked_repo:corp-org/secret-repo"));
      assert.ok(rules.has("blocked_person:李四"));
      assert.ok(rules.has("blocked_keyword:LocalSecretCodename"));
      assert.ok(rules.has("non_global_rule"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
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
      assert.equal(typeof initRes.result.instructions, "string");
      assert.match(initRes.result.instructions, /brain-recall/);
      assert.match(initRes.result.instructions, /brain-capture/);
      assert.match(initRes.result.instructions, /brain-dream/);
      assert.match(initRes.result.instructions, /Recall before assuming/);
      assert.match(initRes.result.instructions, /Write strictly via MCP/);
      assert.ok(
        initRes.result.instructions.length <= 2048,
        `MCP instructions should stay <= 2048 chars (got ${initRes.result.instructions.length})`,
      );

      const listRes = await rpc(2, "tools/list");
      const toolsByName = new Map(listRes.result.tools.map((t) => [t.name, t]));
      const names = [...toolsByName.keys()];
      assert.deepEqual(names, [
        "brain_bootstrap",
        "brain_search",
        "brain_read",
        "brain_graph",
        "brain_capture",
        "brain_upsert",
        "brain_maintain",
      ]);
      assert.match(toolsByName.get("brain_bootstrap").description, /PROACTIVE RECALL RULE/);
      assert.match(toolsByName.get("brain_capture").description, /MCP-ONLY WRITE RULE/);
      assert.match(toolsByName.get("brain_upsert").description, /MCP-ONLY WRITE RULE/);
      for (const roName of ["brain_bootstrap", "brain_search", "brain_read", "brain_graph"]) {
        assert.equal(toolsByName.get(roName).annotations?.readOnlyHint, true, `${roName} should declare readOnlyHint: true`);
        assert.equal(toolsByName.get(roName).annotations?.destructiveHint, false);
        assert.equal(toolsByName.get(roName).annotations?.openWorldHint, false);
      }
      for (const rwName of ["brain_capture", "brain_upsert", "brain_maintain"]) {
        assert.equal(toolsByName.get(rwName).annotations?.readOnlyHint, false, `${rwName} should declare readOnlyHint: false`);
      }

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

  it("ships unified brain-recall/brain-capture/brain-dream skills without host-specific rule hooks", () => {
    const pluginRoot = path.resolve(__dirname, "..");
    assert.equal(fs.existsSync(path.join(pluginRoot, "rules")), false, "rules/ should not exist");
    assert.equal(fs.existsSync(path.join(pluginRoot, "claude", "hooks")), false, "claude/hooks/ should not exist");
    assert.equal(
      fs.existsSync(path.join(pluginRoot, "server", "session-start-hook.mjs")),
      false,
      "session-start-hook.mjs should not exist",
    );

    const claudeManifest = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"),
    );
    assert.equal(claudeManifest.hooks, undefined);
    assert.equal(claudeManifest.mcpServers?.personal_brain?.env, undefined);

    for (const skillName of ["brain-recall", "brain-capture", "brain-dream"]) {
      const skillPath = path.join(pluginRoot, "skills", skillName, "SKILL.md");
      assert.equal(fs.existsSync(skillPath), true, `missing skill: ${skillName}`);
      const raw = fs.readFileSync(skillPath, "utf8");
      const parsed = parseMarkdownDocument(raw);
      assert.equal(parsed.frontmatter.name, skillName);
      assert.equal(typeof parsed.frontmatter.description, "string");
      assert.ok(parsed.frontmatter.description.length > 40, `${skillName} description should be descriptive`);
    }
  });
});

describe("Git versioning, root-meta exclusion, protected-main guardrails, and PR workflow", () => {
  it("excludes root README/AGENTS/CLAUDE from search and supports scoped commits, revert+reindex, protected push guard, sync, and idempotent PR", () => {
    const tmp = makeTempDir("personal-brain-git-");
    const bareRemote = path.join(tmp, "remote.git");
    const mainDir = path.join(tmp, "vault");
    const fakeBinDir = path.join(tmp, "fake-bin");
    fs.mkdirSync(bareRemote, { recursive: true });
    fs.mkdirSync(mainDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    execFileSync("git", ["init", "--bare", "-b", "main", "-q"], { cwd: bareRemote });
    execFileSync("git", ["init", "-b", "main", "-q"], { cwd: mainDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: mainDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainDir });
    execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: mainDir });

    initVault(mainDir, { vaultKind: "main", cliScriptPath: path.join(SERVER_DIR, "cli.mjs") });
    fs.writeFileSync(
      path.join(mainDir, "AGENTS.md"),
      "# Repo Agent Rules\nUniqueGovernanceMarkerForExclusionCheck\n",
      "utf8",
    );

    // Seed initial commit on main and push to bare remote so origin/main + origin/HEAD exist
    execFileSync("git", ["add", "-A"], { cwd: mainDir });
    execFileSync("git", ["commit", "-m", "chore: initial scaffold"], { cwd: mainDir });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: mainDir });
    execFileSync("git", ["remote", "set-head", "origin", "main"], { cwd: mainDir });

    const service = new BrainService({
      defaultVault: "main",
      vaults: { main: { path: mainDir, kind: "main" } },
    });

    const origPath = process.env.PATH;

    try {
      // 1. Root README.md and AGENTS.md are excluded from knowledge search index
      const metaSearch = service.search({ query: "UniqueGovernanceMarkerForExclusionCheck" });
      assert.equal(metaSearch.results.length, 0);
      const readmeSearch = service.search({ query: "Personal Brain Vault" });
      assert.ok(readmeSearch.results.every((r) => r.rel_path !== "README.md" && r.rel_path !== "AGENTS.md"));

      // 2. Create two independent wiki docs while on main
      service.upsert({
        rel_path: "wiki/tech/alpha-note.md",
        frontmatter: {
          type: "Concept",
          title: "Alpha 主题笔记",
          description: "关于 Alpha 架构的总结",
          tags: ["tech"],
          "x-brain": { id: "tech-alpha", domain: "tech", valid_from: "2026-12-21" },
        },
        compiled_truth: "AlphaUniqueKeyword 架构要点。",
        timeline_entry: "创建 Alpha 笔记。",
      });
      service.upsert({
        rel_path: "wiki/tech/beta-note.md",
        frontmatter: {
          type: "Concept",
          title: "Beta 主题笔记",
          description: "关于 Beta 机制的总结",
          tags: ["tech"],
          "x-brain": { id: "tech-beta", domain: "tech", valid_from: "2026-12-21" },
        },
        compiled_truth: "BetaUniqueKeyword 机制要点。",
        timeline_entry: "创建 Beta 笔记。",
      });

      // 3. git_status and git_diff reflect untracked files and protected main
      const st1 = service.maintain({ action: "git_status", vault: "main" }).vaults[0];
      assert.equal(st1.branch, "main");
      assert.equal(st1.is_protected_branch, true);
      assert.equal(st1.clean, false);
      assert.ok(st1.untracked.includes("wiki/tech/alpha-note.md"));
      assert.ok(st1.untracked.includes("wiki/tech/beta-note.md"));

      const diff1 = service.maintain({ action: "git_diff", vault: "main" }).vaults[0];
      assert.ok(diff1.untracked_files.includes("wiki/tech/alpha-note.md"));

      // 4. Direct push to protected main is blocked
      assert.throws(
        () => service.maintain({ action: "git_push", vault: "main" }),
        (err) => err.code === "PROTECTED_BRANCH_PUSH_BLOCKED",
      );

      // 5. Scoped git_commit auto-creates topic branch and commits ONLY alpha-note.md
      const commitAlpha = service.maintain({
        action: "git_commit",
        vault: "main",
        branch: "brain/topic-alpha",
        paths: ["wiki/tech/alpha-note.md"],
        message: "docs(tech): add alpha note",
      }).vaults[0];
      assert.equal(commitAlpha.committed, true);
      assert.equal(commitAlpha.branch, "brain/topic-alpha");
      assert.deepEqual(commitAlpha.files_changed, ["wiki/tech/alpha-note.md"]);

      const stAfterAlpha = service.maintain({ action: "git_status", vault: "main" }).vaults[0];
      assert.equal(stAfterAlpha.branch, "brain/topic-alpha");
      assert.equal(stAfterAlpha.is_protected_branch, false);
      assert.deepEqual(stAfterAlpha.untracked, ["wiki/tech/beta-note.md"]);

      // Commit beta-note.md as a second commit, then inspect git_log per file
      const commitBeta = service.maintain({
        action: "git_commit",
        vault: "main",
        paths: ["wiki/tech/beta-note.md"],
        message: "docs(tech): add beta note",
      }).vaults[0];
      assert.equal(commitBeta.committed, true);

      // Regression: scoped git_commit on a modified tracked file (" M path") must preserve
      // full path (no leading-space trim bug) and enforce Redaction Gate before staging
      const alphaAbs = path.join(mainDir, "wiki/tech/alpha-note.md");
      const alphaOrig = fs.readFileSync(alphaAbs, "utf8");
      fs.writeFileSync(
        alphaAbs,
        alphaOrig + "\nleaked: ghp_1234567890abcdefghijklmnop\n",
        "utf8",
      );
      assert.throws(
        () =>
          service.maintain({
            action: "git_commit",
            vault: "main",
            paths: ["wiki/tech/alpha-note.md"],
            message: "should be blocked by redaction",
          }),
        (err) => err.code === "REDACTION_BLOCKED",
      );
      fs.writeFileSync(alphaAbs, alphaOrig + "\n补充一条脱敏备注。\n", "utf8");
      const commitAlphaMod = service.maintain({
        action: "git_commit",
        vault: "main",
        paths: ["wiki/tech/alpha-note.md"],
        message: "docs(tech): update alpha note",
      }).vaults[0];
      assert.deepEqual(commitAlphaMod.files_changed, ["wiki/tech/alpha-note.md"]);

      const alphaLog = service.maintain({
        action: "git_log",
        vault: "main",
        path: "wiki/tech/alpha-note.md",
      }).vaults[0];
      assert.equal(alphaLog.commits.length, 2);
      assert.equal(alphaLog.commits[0].subject, "docs(tech): update alpha note");
      assert.equal(alphaLog.commits[1].subject, "docs(tech): add alpha note");

      // 6. git_revert removes beta-note.md AND immediately updates SQLite search index
      assert.equal(service.search({ query: "BetaUniqueKeyword" }).results.length, 1);
      const revRes = service.maintain({
        action: "git_revert",
        vault: "main",
        commit_sha: commitBeta.commit_sha,
      }).vaults[0];
      assert.ok(revRes.revert_commit_sha.length >= 7);
      assert.equal(fs.existsSync(path.join(mainDir, "wiki/tech/beta-note.md")), false);
      assert.equal(service.search({ query: "BetaUniqueKeyword" }).results.length, 0);
      assert.equal(service.search({ query: "AlphaUniqueKeyword" }).results.length, 1);

      // 7. git_push pushes topic branch to bare remote
      const pushRes = service.maintain({ action: "git_push", vault: "main" }).vaults[0];
      assert.equal(pushRes.pushed, true);
      assert.equal(pushRes.remote_branch, "brain/topic-alpha");
      const remoteRef = execFileSync(
        "git",
        ["show-ref", "--verify", "refs/heads/brain/topic-alpha"],
        { cwd: bareRemote, encoding: "utf8" },
      ).trim();
      assert.ok(remoteRef.includes("refs/heads/brain/topic-alpha"));

      // 8. git_create_pr enforces guardrails and creates idempotent PR via mock gh CLI
      const prStateFile = path.join(tmp, "mock-pr-state.json");
      const mockGh = path.join(fakeBinDir, "gh");
      fs.writeFileSync(
        mockGh,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(prStateFile)};
if (args[0] === "--version") { console.log("gh version 2.60.0-mock"); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") {
  if (fs.existsSync(stateFile)) {
    console.log(fs.readFileSync(stateFile, "utf8"));
  } else {
    console.log("[]");
  }
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  const titleIdx = args.indexOf("--title");
  const title = titleIdx !== -1 ? args[titleIdx + 1] : "PR";
  const url = "https://github.com/example/personal-brain/pull/42";
  fs.writeFileSync(stateFile, JSON.stringify([{ number: 42, url, title, isDraft: args.includes("--draft") }]));
  console.log(url);
  process.exit(0);
}
process.exit(1);
`,
        { mode: 0o755 },
      );
      process.env.PATH = `${fakeBinDir}:${origPath}`;

      const pr1 = service.maintain({
        action: "git_create_pr",
        vault: "main",
        title: "docs(tech): add alpha note",
        body: "Automated test PR",
      }).vaults[0];
      assert.equal(pr1.created, true);
      assert.equal(pr1.already_exists, false);
      assert.equal(pr1.pr_number, 42);
      assert.equal(pr1.pr_url, "https://github.com/example/personal-brain/pull/42");

      // Second call is idempotent and returns existing open PR
      const pr2 = service.maintain({
        action: "git_create_pr",
        vault: "main",
        title: "docs(tech): add alpha note",
      }).vaults[0];
      assert.equal(pr2.created, false);
      assert.equal(pr2.already_exists, true);
      assert.equal(pr2.pr_number, 42);

      // 9. Simulate remote merge of PR into main, then test git_sync + merged branch cleanup
      execFileSync("git", ["push", "origin", "brain/topic-alpha:main"], { cwd: mainDir });
      const syncRes = service.maintain({
        action: "git_sync",
        vault: "main",
        cleanup_merged: true,
      }).vaults[0];
      assert.equal(syncRes.synced, true);
      assert.equal(syncRes.branch, "main");
      assert.equal(syncRes.deleted_branch, "brain/topic-alpha");
      assert.equal(service.search({ query: "AlphaUniqueKeyword" }).results.length, 1);

      // 10. Cannot open PR from main into main or with 0 commits ahead
      assert.throws(
        () =>
          service.maintain({
            action: "git_create_pr",
            vault: "main",
            title: "should fail on main",
          }),
        (err) => err.code === "PROTECTED_BRANCH_PUSH_BLOCKED",
      );

      service.maintain({ action: "git_branch", vault: "main", branch: "brain/empty-branch" });
      assert.throws(
        () =>
          service.maintain({
            action: "git_create_pr",
            vault: "main",
            title: "should fail no commits",
          }),
        (err) => err.code === "NO_COMMITS_FOR_PR",
      );

      // 11. Outgoing Redaction Gate scans historical commit blobs even if later cleaned/deleted in HEAD
      fs.writeFileSync(
        path.join(mainDir, "wiki/tech/leaked.md"),
        "---\ntype: Note\ntitle: Leaked\n---\nsecret: ghp_1234567890abcdefghijklmnop\n",
        "utf8",
      );
      execFileSync("git", ["add", "wiki/tech/leaked.md"], { cwd: mainDir });
      execFileSync("git", ["commit", "--no-verify", "-m", "simulate bypass"], { cwd: mainDir });
      // Delete the leaked file in a follow-up commit so working tree / HEAD is clean
      fs.rmSync(path.join(mainDir, "wiki/tech/leaked.md"));
      execFileSync("git", ["add", "-A"], { cwd: mainDir });
      execFileSync("git", ["commit", "-m", "delete leaked file later"], { cwd: mainDir });
      assert.throws(
        () => service.maintain({ action: "git_push", vault: "main" }),
        (err) => err.code === "REDACTION_BLOCKED",
      );

      // 12. git_push / git_create_pr with explicit existing local branch while checked out on main
      //     must push refs/heads/<branch> (NOT main's HEAD)
      service.maintain({ action: "git_branch", vault: "main", branch: "main", create: false });
      service.maintain({ action: "git_branch", vault: "main", branch: "brain/side-branch", base: "main" });
      service.upsert({
        rel_path: "wiki/tech/side-only.md",
        frontmatter: {
          type: "Concept",
          title: "Side Branch Note",
          description: "Exists only on side-branch",
          "x-brain": { id: "side-only", domain: "tech", valid_from: "2026-12-21" },
        },
        compiled_truth: "SideBranchUniqueMarker",
        timeline_entry: "Add side note.",
      });
      const sideCommit = service.maintain({
        action: "git_commit",
        vault: "main",
        paths: ["wiki/tech/side-only.md"],
        message: "docs(tech): add side branch note",
      }).vaults[0];
      // Switch back to main before pushing brain/side-branch explicitly
      service.maintain({ action: "git_branch", vault: "main", branch: "main", create: false });
      const sidePush = service.maintain({
        action: "git_push",
        vault: "main",
        branch: "brain/side-branch",
      }).vaults[0];
      assert.equal(sidePush.pushed, true);
      assert.equal(sidePush.local_branch, "brain/side-branch");
      assert.equal(sidePush.head_sha, sideCommit.commit_sha);
      const remoteSideSha = execFileSync(
        "git",
        ["rev-parse", "--short", "refs/heads/brain/side-branch"],
        { cwd: bareRemote, encoding: "utf8" },
      ).trim();
      assert.equal(remoteSideSha, sideCommit.commit_sha);
    } finally {
      process.env.PATH = origPath;
      service.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Dynamic vault path resolution and hot config reload", () => {
  it("resolves vaultPath, PERSONAL_BRAIN_ROOT, cwd auto-detection, unconfigured errors, CLI --vault-path, and live config.json reload", () => {
    const tmp = makeTempDir("personal-brain-paths-");
    const vaultA = path.join(tmp, "custom-vault-a");
    const vaultB = path.join(tmp, "custom-vault-b");
    const emptyDir = path.join(tmp, "not-a-vault");
    const cfgPath = path.join(tmp, "config.json");
    fs.mkdirSync(vaultA, { recursive: true });
    fs.mkdirSync(vaultB, { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });

    initVault(vaultA, { vaultKind: "main" });
    initVault(vaultB, { vaultKind: "main" });

    const origRoot = process.env.PERSONAL_BRAIN_ROOT;
    const origCfg = process.env.PERSONAL_BRAIN_CONFIG;
    delete process.env.PERSONAL_BRAIN_ROOT;
    delete process.env.PERSONAL_BRAIN_CONFIG;

    try {
      // 1. Auto-detect vault from nested subdirectory (cwd walk-up)
      const nestedDir = path.join(vaultA, "wiki", "tech");
      assert.equal(findVaultFromCwd(nestedDir), vaultA);
      assert.equal(findVaultFromCwd(emptyDir), null);

      // 2. Explicit vaultPath resolves directly without any config file
      const directCfg = loadBrainConfig({ vaultPath: vaultA });
      assert.equal(directCfg.vaults.main.path, vaultA);

      // 3. PERSONAL_BRAIN_ROOT overrides default config path
      process.env.PERSONAL_BRAIN_ROOT = vaultB;
      const envCfg = loadBrainConfig({ cwd: emptyDir, checkSibling: false });
      assert.equal(envCfg.vaults.main.path, vaultB);
      delete process.env.PERSONAL_BRAIN_ROOT;

      // 4. Unconfigured BrainService constructs cleanly without crashing, then throws VAULT_NOT_CONFIGURED on use
      const unconfigured = new BrainService({
        configPath: cfgPath,
        cwd: emptyDir,
        checkSibling: false,
      });
      try {
        assert.throws(
          () => unconfigured.bootstrap(),
          (err) => err.code === "VAULT_NOT_CONFIGURED",
        );

        // 5. Writing config.json triggers live hot-reload on the same BrainService instance
        saveBrainConfig(
          {
            defaultVault: "main",
            vaults: { main: { path: vaultA, kind: "main", optional: false } },
          },
          cfgPath,
        );
        const bootA = unconfigured.bootstrap();
        assert.equal(bootA.configured_vaults[0].path, vaultA);

        // Update config.json to relocate main vault to vaultB (bump mtime explicitly for fast filesystems)
        saveBrainConfig(
          {
            defaultVault: "main",
            vaults: { main: { path: vaultB, kind: "main", optional: false } },
          },
          cfgPath,
        );
        const futureTime = new Date(Date.now() + 2000);
        fs.utimesSync(cfgPath, futureTime, futureTime);

        const bootB = unconfigured.bootstrap();
        assert.equal(bootB.configured_vaults[0].path, vaultB);
      } finally {
        unconfigured.close();
      }

      // 6. CLI `init` without --path fails cleanly instead of using a hardcoded path
      let initFailed = false;
      try {
        execFileSync(
          process.execPath,
          ["--no-warnings=ExperimentalWarning", path.join(SERVER_DIR, "cli.mjs"), "init"],
          {
            env: { ...process.env, PERSONAL_BRAIN_ROOT: "", PERSONAL_BRAIN_CONFIG: "" },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (err) {
        initFailed = true;
        assert.match(String(err.stderr), /init requires --path/);
      }
      assert.equal(initFailed, true);

      // 7. CLI `--vault-path` targets an arbitrary vault directly
      const statusRaw = execFileSync(
        process.execPath,
        [
          "--no-warnings=ExperimentalWarning",
          path.join(SERVER_DIR, "cli.mjs"),
          "status",
          "--vault-path",
          vaultB,
        ],
        { encoding: "utf8" },
      );
      const statusJson = JSON.parse(statusRaw);
      assert.equal(statusJson.vaults[0].vault, "main");
      assert.equal(statusJson.vaults[0].total_documents, 3);
    } finally {
      if (origRoot === undefined) delete process.env.PERSONAL_BRAIN_ROOT;
      else process.env.PERSONAL_BRAIN_ROOT = origRoot;
      if (origCfg === undefined) delete process.env.PERSONAL_BRAIN_CONFIG;
      else process.env.PERSONAL_BRAIN_CONFIG = origCfg;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("covers security and edge-case regressions: staged blob check, capture metadata redaction, merge blob scan, explicit push refspec, empty paths, deleted-note conflict, sealed read isolation, dynamic mount, and timezone staleness", () => {
    const tmp = makeTempDir("personal-brain-sec-");
    const bareRemote = path.join(tmp, "remote.git");
    const mainDir = path.join(tmp, "main");
    const sealedDir = path.join(tmp, "sealed");
    fs.mkdirSync(bareRemote, { recursive: true });
    fs.mkdirSync(mainDir, { recursive: true });

    execFileSync("git", ["init", "--bare", "-b", "main", "-q"], { cwd: bareRemote });
    execFileSync("git", ["init", "-b", "main", "-q"], { cwd: mainDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: mainDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainDir });
    execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: mainDir });
    initVault(mainDir, { vaultKind: "main", cliScriptPath: path.join(SERVER_DIR, "cli.mjs") });
    fs.writeFileSync(
      path.join(mainDir, ".brain", "redaction.local.json"),
      JSON.stringify({ blocked_keywords: ["CorpInternalCodename"] }),
      "utf8",
    );
    execFileSync("git", ["add", "-A"], { cwd: mainDir });
    execFileSync("git", ["commit", "-m", "chore: seed"], { cwd: mainDir });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: mainDir });
    execFileSync("git", ["remote", "set-head", "origin", "main"], { cwd: mainDir });

    // Start BrainService with sealed vault NOT yet mounted on disk
    const service = new BrainService({
      defaultVault: "main",
      vaults: {
        main: { path: mainDir, kind: "main" },
        sealed: { path: sealedDir, kind: "sealed", optional: true },
      },
    });

    try {
      // 1. capture scans source_ref and tags (not just title/content)
      assert.throws(
        () =>
          service.capture({
            kind: "session",
            title: "Clean Title",
            content: "Clean body text",
            source_ref: "https://CorpInternalCodename.example/doc/1",
          }),
        (err) => err.code === "REDACTION_BLOCKED",
      );
      assert.throws(
        () =>
          service.capture({
            kind: "session",
            title: "Clean Title",
            content: "Clean body text",
            tags: ["CorpInternalCodename"],
          }),
        (err) => err.code === "REDACTION_BLOCKED",
      );

      // 2. Staged index check catches staged secret even after working tree is cleaned without re-staging
      const dirtyRel = "wiki/tech/staged-secret.md";
      const dirtyAbs = path.join(mainDir, dirtyRel);
      fs.writeFileSync(dirtyAbs, "---\ntype: Note\ntitle: S\n---\nCorpInternalCodename\n", "utf8");
      execFileSync("git", ["add", dirtyRel], { cwd: mainDir });
      fs.writeFileSync(dirtyAbs, "---\ntype: Note\ntitle: S\n---\nclean now in working tree\n", "utf8");
      const stagedCheck = checkStagedForRedaction({ name: "main", path: mainDir, kind: "main" });
      assert.equal(stagedCheck.ok, false);
      assert.equal(stagedCheck.findings[0].rel_path, dirtyRel);
      execFileSync("git", ["reset", "HEAD", "--", dirtyRel], { cwd: mainDir });
      fs.rmSync(dirtyAbs);

      // 3. Explicit empty paths in git_commit is rejected rather than falling back to git add -A
      assert.throws(
        () =>
          service.maintain({
            action: "git_commit",
            vault: "main",
            paths: [""],
            message: "should reject empty paths",
          }),
        (err) => err.code === "INVALID_PATH",
      );

      // 4. Upsert with expected_hash on a deleted note conflicts instead of resurrecting
      const created = service.upsert({
        rel_path: "wiki/tech/ephemeral.md",
        frontmatter: {
          type: "Concept",
          title: "Ephemeral Note",
          stale_after: "2026-01-01T07:00:00+08:00", // == 2025-12-31T23:00:00Z (stale at 2026-01-01T00:00:00Z)
          "x-brain": { id: "ephemeral-note", domain: "tech", valid_from: "2025-01-01" },
        },
        compiled_truth: "Temporary body",
      });
      // 5. Timezone-aware staleness check catches 07:00+08:00 as stale at 00:00Z
      const idx = service.getIndex("main");
      const lintAtUtc = idx.getLintFindings("2026-01-01T00:00:00Z");
      assert.ok(lintAtUtc.stale_documents.some((d) => d.doc_id === "main:ephemeral-note"));

      fs.rmSync(path.join(mainDir, "wiki/tech/ephemeral.md"));
      assert.throws(
        () =>
          service.upsert({
            rel_path: "wiki/tech/ephemeral.md",
            frontmatter: { type: "Concept", title: "Ephemeral Note" },
            compiled_truth: "Should not resurrect",
            expected_hash: created.content_hash,
          }),
        (err) => err.code === "OPTIMISTIC_LOCK_CONFLICT",
      );

      // 6. Dynamic mount state + unqualified brain_read must NOT leak sealed documents
      fs.mkdirSync(sealedDir, { recursive: true });
      initVault(sealedDir, { vaultKind: "sealed" });
      service.upsert({
        vault: "sealed",
        rel_path: "wiki/life/private-key-note.md",
        frontmatter: {
          type: "Note",
          title: "Sealed Only Note",
          "x-brain": { id: "sealed-only-id", domain: "life", valid_from: "2026-12-21" },
        },
        compiled_truth: "Top secret vault record.",
      });
      // Unqualified lookup without vault='sealed' must fail NOT_FOUND
      assert.throws(
        () => service.read({ doc_id: "sealed-only-id" }),
        (err) => err.code === "NOT_FOUND",
      );
      // Explicit vault-qualified lookup succeeds
      const sealedRead = service.read({ doc_id: "sealed:sealed-only-id" });
      assert.ok(sealedRead.content.includes("Top secret vault record."));
      // Unmounting sealed directory is reflected immediately
      fs.rmSync(sealedDir, { recursive: true, force: true });
      assert.throws(
        () => service.read({ doc_id: "sealed:sealed-only-id" }),
        (err) => err.code === "VAULT_NOT_MOUNTED",
      );

      // 7. Merge-commit conflict resolution introducing a secret is caught by outgoing blob scan (-m)
      service.maintain({ action: "git_branch", vault: "main", branch: "brain/merge-a", base: "main" });
      fs.writeFileSync(path.join(mainDir, "wiki/tech/shared.md"), "---\ntype: Note\ntitle: Shared\n---\nline A\n", "utf8");
      execFileSync("git", ["add", "wiki/tech/shared.md"], { cwd: mainDir });
      execFileSync("git", ["commit", "-m", "branch a"], { cwd: mainDir });

      service.maintain({ action: "git_branch", vault: "main", branch: "brain/merge-b", base: "main" });
      fs.writeFileSync(path.join(mainDir, "wiki/tech/shared.md"), "---\ntype: Note\ntitle: Shared\n---\nline B\n", "utf8");
      execFileSync("git", ["add", "wiki/tech/shared.md"], { cwd: mainDir });
      execFileSync("git", ["commit", "-m", "branch b"], { cwd: mainDir });

      // Merge brain/merge-a into brain/merge-b, resolving conflict with a leaked secret
      try {
        execFileSync("git", ["merge", "--no-commit", "brain/merge-a"], { cwd: mainDir, stdio: "ignore" });
      } catch {
        // Expected merge conflict
      }
      fs.writeFileSync(
        path.join(mainDir, "wiki/tech/shared.md"),
        "---\ntype: Note\ntitle: Shared\n---\nresolved with CorpInternalCodename\n",
        "utf8",
      );
      execFileSync("git", ["add", "wiki/tech/shared.md"], { cwd: mainDir });
      execFileSync("git", ["commit", "--no-verify", "-m", "merge with leaked resolution"], { cwd: mainDir });
      assert.throws(
        () => service.maintain({ action: "git_push", vault: "main" }),
        (err) => err.code === "REDACTION_BLOCKED",
      );

      // 8. Explicit destination refspec prevents remote.origin.push from remapping topic branch to main
      service.maintain({ action: "git_branch", vault: "main", branch: "brain/safe-topic", base: "main" });
      fs.writeFileSync(path.join(mainDir, "wiki/tech/safe.md"), "---\ntype: Note\ntitle: Safe\n---\nclean\n", "utf8");
      execFileSync("git", ["add", "wiki/tech/safe.md"], { cwd: mainDir });
      execFileSync("git", ["commit", "-m", "clean topic commit"], { cwd: mainDir });
      execFileSync("git", ["config", "remote.origin.push", "refs/heads/brain/safe-topic:refs/heads/main"], { cwd: mainDir });
      const origMainSha = execFileSync("git", ["rev-parse", "refs/heads/main"], {
        cwd: bareRemote,
        encoding: "utf8",
      }).trim();
      service.maintain({ action: "git_push", vault: "main" });
      const afterMainSha = execFileSync("git", ["rev-parse", "refs/heads/main"], {
        cwd: bareRemote,
        encoding: "utf8",
      }).trim();
      assert.equal(afterMainSha, origMainSha); // main untouched!
      const pushedTopicSha = execFileSync("git", ["rev-parse", "refs/heads/brain/safe-topic"], {
        cwd: bareRemote,
        encoding: "utf8",
      }).trim();
      assert.ok(pushedTopicSha !== origMainSha);

      // 9. Dirty commit message and dirty PR title/body are blocked fail-closed
      fs.writeFileSync(path.join(mainDir, "wiki/tech/msg-check.md"), "---\ntype: Note\ntitle: Clean\n---\nclean\n", "utf8");
      assert.throws(
        () =>
          service.maintain({
            action: "git_commit",
            vault: "main",
            paths: ["wiki/tech/msg-check.md"],
            message: "docs: mention CorpInternalCodename in commit msg",
          }),
        (err) =>
          err.code === "REDACTION_BLOCKED" &&
          err.details?.findings?.some((f) => f.rel_path === "<commit-message>"),
      );
      assert.throws(
        () =>
          service.maintain({
            action: "git_commit",
            vault: "main",
            message: "docs: full commit with CorpInternalCodename",
          }),
        (err) => err.code === "REDACTION_BLOCKED",
      );
      // Full-commit failure must unstage files cleanly
      const stagedAfterFail = execFileSync("git", ["diff", "--cached", "--name-only"], {
        cwd: mainDir,
        encoding: "utf8",
      }).trim();
      assert.equal(stagedAfterFail, "");

      // Outgoing push also blocks a dirty commit message created with --no-verify
      service.maintain({ action: "git_branch", vault: "main", branch: "brain/dirty-msg", base: "main" });
      execFileSync("git", ["add", "wiki/tech/msg-check.md"], { cwd: mainDir });
      execFileSync("git", ["commit", "--no-verify", "-m", "chore: leak CorpInternalCodename"], {
        cwd: mainDir,
      });
      assert.throws(
        () => service.maintain({ action: "git_push", vault: "main" }),
        (err) =>
          err.code === "REDACTION_BLOCKED" &&
          err.details?.findings?.some((f) => f.rel_path === "<commit-message>"),
      );

      // PR creation blocks dirty title or body before pushing or calling gh
      assert.throws(
        () =>
          service.maintain({
            action: "git_create_pr",
            vault: "main",
            branch: "brain/safe-topic",
            title: "docs: CorpInternalCodename update",
            body: "clean body",
          }),
        (err) =>
          err.code === "REDACTION_BLOCKED" &&
          err.details?.findings?.some((f) => f.rel_path === "<pr-title>"),
      );
      assert.throws(
        () =>
          service.maintain({
            action: "git_create_pr",
            vault: "main",
            branch: "brain/safe-topic",
            title: "docs: clean title",
            body: "details referencing CorpInternalCodename",
          }),
        (err) =>
          err.code === "REDACTION_BLOCKED" &&
          err.details?.findings?.some((f) => f.rel_path === "<pr-body>"),
      );

      // 10. pre-commit hook fails closed when CLI path is missing
      let hookFailedClosed = false;
      try {
        execFileSync("bash", [path.join(mainDir, ".git", "hooks", "pre-commit")], {
          cwd: mainDir,
          env: { ...process.env, PERSONAL_BRAIN_CLI: path.join(tmp, "missing-cli.mjs") },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        hookFailedClosed = true;
        assert.match(String(err.stderr), /blocking commit fail-closed/);
      }
      assert.equal(hookFailedClosed, true);

      // 11. CLI `redaction-check --all` audits the whole vault and exits 1 on violation
      const cleanAuditOut = execFileSync(
        process.execPath,
        [
          "--no-warnings=ExperimentalWarning",
          path.join(SERVER_DIR, "cli.mjs"),
          "redaction-check",
          "--all",
          "--vault-path",
          mainDir,
        ],
        { encoding: "utf8" },
      );
      assert.equal(JSON.parse(cleanAuditOut).ok, true);

      const dirtyAuditFile = path.join(mainDir, "wiki/tech/audit-dirty.md");
      fs.writeFileSync(dirtyAuditFile, "---\ntype: Note\ntitle: Dirty\n---\nCorpInternalCodename\n", "utf8");
      let allAuditBlocked = false;
      try {
        execFileSync(
          process.execPath,
          [
            "--no-warnings=ExperimentalWarning",
            path.join(SERVER_DIR, "cli.mjs"),
            "redaction-check",
            "--all",
            "--vault-path",
            mainDir,
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (err) {
        allAuditBlocked = true;
        assert.match(String(err.stderr), /audit-dirty\.md/);
      }
      assert.equal(allAuditBlocked, true);
      fs.rmSync(dirtyAuditFile);
    } finally {
      service.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Vault template scaffold, upgrade, and bootstrap end-to-end", () => {
  it("scaffolds full uncompiled template files, initializes Git + pre-commit hook, and tracks templateVersion", () => {
    const tmp = makeTempDir("personal-brain-tmpl-init-");
    const vaultDir = path.join(tmp, "fresh-vault");
    const customRepo = "https://example.com/alice/personal-agent.git";

    try {
      const res = initVault(vaultDir, {
        vaultKind: "main",
        cliScriptPath: path.join(SERVER_DIR, "cli.mjs"),
        gitInit: true,
        agentRepoUrl: customRepo,
      });

      assert.equal(res.template_version, VAULT_TEMPLATE_VERSION);
      assert.equal(res.git_initialized, true);
      assert.equal(res.pre_commit_hook_installed, true);
      assert.ok(fs.existsSync(path.join(vaultDir, "AGENTS.md")));
      assert.ok(fs.existsSync(path.join(vaultDir, "README.md")));
      assert.ok(fs.existsSync(path.join(vaultDir, "scripts", "bootstrap.sh")));
      assert.ok(fs.existsSync(path.join(vaultDir, ".gitignore")));
      assert.ok(fs.existsSync(path.join(vaultDir, ".git", "hooks", "pre-commit")));

      const bootstrapStat = fs.statSync(path.join(vaultDir, "scripts", "bootstrap.sh"));
      assert.ok((bootstrapStat.mode & 0o111) !== 0, "scripts/bootstrap.sh should be executable");
      const bootstrapText = fs.readFileSync(path.join(vaultDir, "scripts", "bootstrap.sh"), "utf8");
      assert.ok(bootstrapText.includes(customRepo));
      const readmeText = fs.readFileSync(path.join(vaultDir, "README.md"), "utf8");
      assert.ok(readmeText.includes(customRepo));

      const schema = JSON.parse(fs.readFileSync(path.join(vaultDir, ".brain", "schema.json"), "utf8"));
      assert.equal(schema.templateVersion, VAULT_TEMPLATE_VERSION);

      const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: vaultDir,
        encoding: "utf8",
      }).trim();
      assert.equal(branch, "main");

      const tmplStatus = getVaultTemplateStatus(vaultDir);
      assert.equal(tmplStatus.outdated, false);
      assert.equal(tmplStatus.current_version, VAULT_TEMPLATE_VERSION);
      assert.deepEqual(tmplStatus.missing_managed_files, []);

      // Credential-bearing HTTPS repo URLs (including '@' in username/password) must have full userinfo stripped
      const tokenVault = path.join(tmp, "token-url-vault");
      initVault(tokenVault, {
        vaultKind: "main",
        agentRepoUrl: "https://alice@company.com:ghp_1234567890abcdefghijklmnop@github.com/alice/personal-agent.git",
      });
      const tokenBootstrap = fs.readFileSync(path.join(tokenVault, "scripts", "bootstrap.sh"), "utf8");
      const tokenReadme = fs.readFileSync(path.join(tokenVault, "README.md"), "utf8");
      assert.equal(tokenBootstrap.includes("ghp_"), false);
      assert.equal(tokenBootstrap.includes("alice@company.com"), false);
      assert.equal(tokenReadme.includes("ghp_"), false);
      assert.ok(tokenBootstrap.includes("https://github.com/alice/personal-agent.git"));
      assert.ok(tokenReadme.includes("https://github.com/alice/personal-agent"));

      // Shell metacharacters or leading '-' in agentRepoUrl are rejected at the trust boundary
      assert.throws(
        () => initVault(path.join(tmp, "bad-url-1"), { agentRepoUrl: "https://example.com/$(whoami).git" }),
        (err) => err.code === "INVALID_ARGUMENT",
      );
      assert.throws(
        () => initVault(path.join(tmp, "bad-url-2"), { agentRepoUrl: "--upload-pack=evil" }),
        (err) => err.code === "INVALID_ARGUMENT",
      );

      // SSH URLs (including ssh://host:port) derive clean HTTPS web links and are preserved across upgrades
      const sshVault = path.join(tmp, "ssh-url-vault");
      initVault(sshVault, {
        vaultKind: "main",
        agentRepoUrl: "ssh://git@gitlab.example.com:2222/alice/personal-agent.git",
      });
      const sshReadmeBefore = fs.readFileSync(path.join(sshVault, "README.md"), "utf8");
      assert.ok(sshReadmeBefore.includes("https://gitlab.example.com/alice/personal-agent)"));
      assert.ok(sshReadmeBefore.includes("git clone ssh://git@gitlab.example.com:2222/alice/personal-agent.git"));
      const sshUpgrade = upgradeVault(sshVault, { dryRun: false });
      assert.deepEqual(sshUpgrade.updated_files, []);
      assert.ok(
        fs.readFileSync(path.join(sshVault, "scripts", "bootstrap.sh"), "utf8").includes(
          "ssh://git@gitlab.example.com:2222/alice/personal-agent.git",
        ),
      );

      // Re-running initVault on an already-populated vault does not recreate deleted .gitkeep files
      const populatedDir = path.join(tmp, "populated-vault");
      fs.mkdirSync(path.join(populatedDir, "wiki", "tech"), { recursive: true });
      fs.writeFileSync(path.join(populatedDir, "wiki", "tech", "existing.md"), "---\ntype: Note\ntitle: Existing\n---\n\nHi\n", "utf8");
      initVault(populatedDir, { vaultKind: "main" });
      assert.equal(fs.existsSync(path.join(populatedDir, "wiki", "tech", ".gitkeep")), false);
      assert.equal(fs.existsSync(path.join(populatedDir, "wiki", "life", ".gitkeep")), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("upgrades legacy v0 vaults safely with dry-run, non-destructive merges, and strict preservation of personal data", () => {
    const tmp = makeTempDir("personal-brain-tmpl-upgrade-");
    const v0Dir = path.join(tmp, "legacy-vault");
    fs.mkdirSync(path.join(v0Dir, ".brain"), { recursive: true });
    fs.mkdirSync(path.join(v0Dir, "profile"), { recursive: true });
    fs.mkdirSync(path.join(v0Dir, "wiki", "tech"), { recursive: true });
    initGitRepo(v0Dir);

    const legacySchema = {
      types: ["Concept", "CustomNote"],
      statuses: ["active", "archived"],
      sensitivities: ["public", "core"],
      defaultStaleDays: 90,
      customField: "keep-me",
    };
    const legacyRedaction = JSON.stringify(
      { enabled: true, blocked_domains: [], blocked_keywords: ["MyTeamWord"], custom_regexes: [], allowlist_patterns: [] },
      null,
      2,
    );
    const localRedaction = JSON.stringify({ blocked_keywords: ["LocalOnlySecret"] });
    const userProfile = "---\ntype: Profile\ntitle: Custom Identity\n---\n\nMy private identity notes.\n";
    const userWiki = "---\ntype: Concept\ntitle: User Note\n---\n\n## Compiled Truth\n\nKeep untouched.\n";

    fs.writeFileSync(path.join(v0Dir, ".brain", "schema.json"), JSON.stringify(legacySchema, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(v0Dir, ".brain", "redaction.json"), legacyRedaction, "utf8");
    fs.writeFileSync(path.join(v0Dir, ".brain", "redaction.local.json"), localRedaction, "utf8");
    fs.writeFileSync(path.join(v0Dir, ".gitignore"), ".brain-index/\nmy-local-scratch/\n", "utf8");
    fs.writeFileSync(path.join(v0Dir, "README.md"), "# Old Stub README\n", "utf8");
    fs.writeFileSync(path.join(v0Dir, "profile", "identity.md"), userProfile, "utf8");
    fs.writeFileSync(path.join(v0Dir, "wiki", "tech", "custom-note.md"), userWiki, "utf8");

    const service = new BrainService({
      defaultVault: "main",
      vaults: { main: { path: v0Dir, kind: "main" } },
    });

    try {
      // 1. status & lint flag outdated template before upgrade
      const statusBefore = service.maintain({ action: "status", vault: "main" }).vaults[0];
      assert.equal(statusBefore.template.outdated, true);
      assert.equal(statusBefore.template.current_version, 0);
      assert.ok(statusBefore.template.missing_managed_files.includes("AGENTS.md"));
      assert.ok(statusBefore.template.missing_managed_files.includes("scripts/bootstrap.sh"));

      const lintBefore = service.maintain({ action: "lint", vault: "main" }).vaults[0];
      assert.equal(lintBefore.template.outdated, true);

      // 2. Dry-run plans creates/updates without modifying disk
      const dry = upgradeVault(v0Dir, { dryRun: true, cliScriptPath: path.join(SERVER_DIR, "cli.mjs") });
      assert.equal(dry.dry_run, true);
      assert.equal(dry.previous_version, 0);
      assert.ok(dry.created_files.includes("AGENTS.md"));
      assert.ok(dry.created_files.includes("scripts/bootstrap.sh"));
      assert.ok(dry.updated_files.includes(".gitignore"));
      assert.ok(dry.updated_files.includes(".brain/schema.json"));
      assert.ok(dry.updated_files.includes("README.md"));
      assert.equal(fs.existsSync(path.join(v0Dir, "AGENTS.md")), false);
      assert.equal(fs.readFileSync(path.join(v0Dir, "README.md"), "utf8"), "# Old Stub README\n");

      // 3. Apply upgrade
      const applied = upgradeVault(v0Dir, { dryRun: false, cliScriptPath: path.join(SERVER_DIR, "cli.mjs") });
      assert.equal(applied.dry_run, false);
      assert.equal(applied.template_version, VAULT_TEMPLATE_VERSION);
      assert.equal(applied.pre_commit_hook_installed, true);
      assert.ok(fs.existsSync(path.join(v0Dir, "AGENTS.md")));
      assert.ok(fs.existsSync(path.join(v0Dir, "scripts", "bootstrap.sh")));
      assert.ok((fs.statSync(path.join(v0Dir, "scripts", "bootstrap.sh")).mode & 0o111) !== 0);

      // Non-destructive .gitignore merge preserved custom entry and added missing required lines
      const mergedIgnore = fs.readFileSync(path.join(v0Dir, ".gitignore"), "utf8");
      assert.ok(mergedIgnore.includes("my-local-scratch/"));
      assert.ok(mergedIgnore.includes(".brain/redaction.local.json"));

      // Non-destructive .brain/schema.json merge preserved custom type, defaultStaleDays, and customField
      const mergedSchema = JSON.parse(fs.readFileSync(path.join(v0Dir, ".brain", "schema.json"), "utf8"));
      assert.equal(mergedSchema.templateVersion, VAULT_TEMPLATE_VERSION);
      assert.equal(mergedSchema.defaultStaleDays, 90);
      assert.equal(mergedSchema.customField, "keep-me");
      assert.ok(mergedSchema.types.includes("CustomNote"));
      assert.ok(mergedSchema.types.includes("Playbook"));
      assert.ok(mergedSchema.statuses.includes("superseded"));

      // User data & redaction configs strictly untouched byte-for-byte
      assert.equal(fs.readFileSync(path.join(v0Dir, ".brain", "redaction.json"), "utf8"), legacyRedaction);
      assert.equal(fs.readFileSync(path.join(v0Dir, ".brain", "redaction.local.json"), "utf8"), localRedaction);
      assert.equal(fs.readFileSync(path.join(v0Dir, "profile", "identity.md"), "utf8"), userProfile);
      assert.equal(fs.readFileSync(path.join(v0Dir, "wiki", "tech", "custom-note.md"), "utf8"), userWiki);

      // 4. status & lint now report up-to-date, and re-running upgrade is idempotent
      const statusAfter = service.maintain({ action: "status", vault: "main" }).vaults[0];
      assert.equal(statusAfter.template.outdated, false);
      const rerun = upgradeVault(v0Dir, { dryRun: false });
      assert.deepEqual(rerun.created_files, []);
      assert.deepEqual(rerun.updated_files, []);
    } finally {
      service.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports end-to-end bootstrap.sh zero-to-one creation, thin Vault launcher delegation, worktree guard, and CLI upgrade", () => {
    const tmp = makeTempDir("personal-brain-bootstrap-e2e-");
    const vaultDir = path.join(tmp, "new-brain");
    const worktreeDir = path.join(tmp, "linked-wt");
    const cfg1 = path.join(tmp, "config1.json");
    const cfg2 = path.join(tmp, "config2.json");
    const cfg3 = path.join(tmp, "config3.json");
    const pluginDir = path.resolve(__dirname, "..");
    const agentRoot = path.resolve(pluginDir, "..", "..");
    const engineBootstrap = path.join(pluginDir, "scripts", "bootstrap.sh");

    try {
      // 1. Engine bootstrap.sh creates a brand-new Vault from scratch (zero-to-one)
      execFileSync(
        "bash",
        [engineBootstrap, "--vault-dir", vaultDir, "--config", cfg1, "--hosts", "none"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );

      assert.ok(fs.existsSync(path.join(vaultDir, ".git")));
      assert.ok(fs.existsSync(path.join(vaultDir, "AGENTS.md")));
      assert.ok(fs.existsSync(path.join(vaultDir, "README.md")));
      assert.ok(fs.existsSync(path.join(vaultDir, "scripts", "bootstrap.sh")));
      assert.ok(fs.existsSync(path.join(vaultDir, ".brain-index", "index.sqlite")));
      const savedCfg1 = JSON.parse(fs.readFileSync(cfg1, "utf8"));
      assert.equal(fs.realpathSync(savedCfg1.vaults.main.path), fs.realpathSync(vaultDir));

      // 2. Thin Vault launcher delegates cleanly to engine bootstrap.sh (even when agentRoot is a worktree)
      execFileSync(
        "bash",
        [
          path.join(vaultDir, "scripts", "bootstrap.sh"),
          "--agent-dir",
          agentRoot,
          "--config",
          cfg2,
          "--hosts",
          "none",
          "--no-pull",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const savedCfg2 = JSON.parse(fs.readFileSync(cfg2, "utf8"));
      assert.equal(fs.realpathSync(savedCfg2.vaults.main.path), fs.realpathSync(vaultDir));

      // 2b. Bootstrapping a sealed vault succeeds and verifies status even if PERSONAL_BRAIN_ROOT is set
      const sealedVaultDir = path.join(tmp, "sealed-brain");
      const sealedCfg = path.join(tmp, "sealed-config.json");
      const sealedOut = execFileSync(
        "bash",
        [
          engineBootstrap,
          "--vault-dir",
          sealedVaultDir,
          "--vault-name",
          "sealed",
          "--vault-kind",
          "sealed",
          "--config",
          sealedCfg,
          "--hosts",
          "none",
        ],
        {
          env: { ...process.env, PERSONAL_BRAIN_ROOT: vaultDir },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      assert.match(sealedOut, /"vault": "sealed"/);

      // 3. Thin Vault launcher --help prints launcher usage regardless of whether agent-dir exists
      const helpOutMissing = execFileSync(
        "bash",
        [
          path.join(vaultDir, "scripts", "bootstrap.sh"),
          "--agent-dir",
          path.join(tmp, "nonexistent-agent"),
          "--help",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      assert.match(helpOutMissing, /Thin Vault launcher/);
      assert.match(helpOutMissing, /Usage: \.\/scripts\/bootstrap\.sh/);
      assert.equal(fs.existsSync(path.join(tmp, "nonexistent-agent")), false);

      const helpOutExisting = execFileSync(
        "bash",
        [
          path.join(vaultDir, "scripts", "bootstrap.sh"),
          "--agent-dir",
          agentRoot,
          "--help",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      assert.match(helpOutExisting, /Thin Vault launcher/);
      assert.match(helpOutExisting, /Usage: \.\/scripts\/bootstrap\.sh/);

      // 4. Linked Git worktree is refused by bootstrap guard
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: vaultDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: vaultDir });
      execFileSync("git", ["add", "-A"], { cwd: vaultDir });
      execFileSync("git", ["commit", "-m", "chore: init vault"], { cwd: vaultDir });
      execFileSync("git", ["worktree", "add", "-b", "test-wt", worktreeDir], {
        cwd: vaultDir,
        stdio: "ignore",
      });
      let worktreeBlocked = false;
      try {
        execFileSync(
          "bash",
          [
            path.join(worktreeDir, "scripts", "bootstrap.sh"),
            "--agent-dir",
            agentRoot,
            "--config",
            cfg3,
            "--hosts",
            "none",
            "--no-pull",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (err) {
        worktreeBlocked = true;
        assert.match(String(err.stderr), /Refusing to register a linked Git worktree/);
      }
      assert.equal(worktreeBlocked, true);

      // 5. CLI `upgrade --vault-path --dry-run` reports clean up-to-date vault
      const cliUpgradeRaw = execFileSync(
        process.execPath,
        [
          "--no-warnings=ExperimentalWarning",
          path.join(SERVER_DIR, "cli.mjs"),
          "upgrade",
          "--vault-path",
          vaultDir,
          "--dry-run",
        ],
        { encoding: "utf8" },
      );
      const cliUpgrade = JSON.parse(cliUpgradeRaw);
      assert.equal(cliUpgrade.dry_run, true);
      assert.equal(cliUpgrade.template_version, VAULT_TEMPLATE_VERSION);
      assert.deepEqual(cliUpgrade.created_files, []);
      assert.deepEqual(cliUpgrade.updated_files, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
