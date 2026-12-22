import { describe, it, expect } from "vitest";
import {
  isDocOnlyIssue,
  isNonActionableIssue,
  nonActionableReason,
  isLabelFarming,
  hasTemplatedTitle,
  detectLabelFarmingRepos,
  applyPerRepoCap,
  DOC_ONLY_LABELS,
  BEGINNER_LABELS,
  type GitHubSearchItem,
} from "./issue-filtering.js";

/** Helper to create a minimal GitHubSearchItem. */
function makeItem(overrides: Partial<GitHubSearchItem> = {}): GitHubSearchItem {
  return {
    html_url: "https://github.com/owner/repo/issues/1",
    repository_url: "https://api.github.com/repos/owner/repo",
    updated_at: "2025-06-01T00:00:00Z",
    ...overrides,
  };
}

describe("isDocOnlyIssue", () => {
  it("returns false for items with no labels", () => {
    expect(isDocOnlyIssue(makeItem())).toBe(false);
    expect(isDocOnlyIssue(makeItem({ labels: [] }))).toBe(false);
  });

  it("returns true when all labels are doc-related", () => {
    expect(
      isDocOnlyIssue(makeItem({ labels: [{ name: "documentation" }] })),
    ).toBe(true);
    expect(
      isDocOnlyIssue(
        makeItem({ labels: [{ name: "docs" }, { name: "typo" }] }),
      ),
    ).toBe(true);
  });

  it("returns false when labels are mixed", () => {
    expect(
      isDocOnlyIssue(
        makeItem({
          labels: [{ name: "documentation" }, { name: "good first issue" }],
        }),
      ),
    ).toBe(false);
  });

  it("handles string-format labels", () => {
    expect(
      isDocOnlyIssue(
        makeItem({ labels: ["documentation", "spelling"] as any }),
      ),
    ).toBe(true);
    expect(
      isDocOnlyIssue(makeItem({ labels: ["documentation", "bug"] as any })),
    ).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(
      isDocOnlyIssue(makeItem({ labels: [{ name: "Documentation" }] })),
    ).toBe(true);
    expect(isDocOnlyIssue(makeItem({ labels: [{ name: "DOCS" }] }))).toBe(true);
  });

  it("ignores labels with empty names", () => {
    expect(
      isDocOnlyIssue(makeItem({ labels: [{ name: "" }, { name: "docs" }] })),
    ).toBe(true);
    // All labels empty → not doc-only
    expect(isDocOnlyIssue(makeItem({ labels: [{ name: "" }] }))).toBe(false);
  });

  it("covers all DOC_ONLY_LABELS", () => {
    for (const label of DOC_ONLY_LABELS) {
      expect(isDocOnlyIssue(makeItem({ labels: [{ name: label }] }))).toBe(
        true,
      );
    }
  });
});

describe("isNonActionableIssue", () => {
  const item = (title: string, labels: string[] = []) =>
    makeItem({ title, labels: labels.map((name) => ({ name })) });

  it("drops question/discussion/support labels even alongside other labels", () => {
    expect(
      isNonActionableIssue(item("Add retry to client", ["bug", "question"])),
    ).toBe(true);
    expect(
      isNonActionableIssue(item("Add retry to client", ["Discussion"])),
    ).toBe(true);
    expect(isNonActionableIssue(item("Add retry to client", ["support"]))).toBe(
      true,
    );
  });

  it("drops question-shaped titles", () => {
    expect(
      isNonActionableIssue(
        item("Does the self-signed certificate work on your appliance?"),
      ),
    ).toBe(true);
    expect(
      isNonActionableIssue(item("How do I configure the output format")),
    ).toBe(true);
    // Only the ? marks this one.
    expect(isNonActionableIssue(item("Support for Windows on ARM?"))).toBe(
      true,
    );
  });

  it.each([
    "Is it possible to disable the progress bar",
    "Can we add support for pnpm workspaces",
    "Is there a way to skip the cache",
    "Should I use the sync or async client",
    "Does anyone have this working on Alpine",
    "Why does the build take so long",
  ])("drops question title without a trailing ?: %s", (title) => {
    expect(isNonActionableIssue(item(title))).toBe(true);
  });

  it.each([
    "Can't open files with spaces in path",
    "Does not compile on Windows 11",
    "Should not throw on empty input",
    "Do not retry on 4xx responses",
    "Will crash if config missing",
    "Has no effect when flag is set",
    "Is-even returns wrong result",
  ])("keeps negated or imperative bug title: %s", (title) => {
    expect(isNonActionableIssue(item(title))).toBe(false);
  });

  it("drops placeholder titles of one word", () => {
    expect(isNonActionableIssue(item("logan"))).toBe(true);
    expect(isNonActionableIssue(item("  "))).toBe(true);
  });

  it.each([
    "When saving a file, the editor crashes",
    "Where clause with NULL throws in query builder",
    "How-to guide has dead links",
    "Support pagination",
    "Memory leak",
    "修复登录页面在移动端无法滚动的问题",
    "When I resize the window the sidebar disappears",
    "When-expression with two branches is not formatted",
    "What's New dialog is empty after upgrade",
    "What is new page shows the wrong version",
    "Which-key popup flickers on resize",
    "Who column missing from the audit log",
    "Where is null generates invalid SQL",
    "Why-did-you-render breaks with React 19",
    "Have a setting for the default branch",
    "Do the migration in one transaction",
    "Crash when saving a large file",
    "Tippfehler im README",
    "ログイン画面が表示されない",
    "ไม่สามารถบันทึกไฟล์ได้",
    "로그인 오류",
    "Dependency dashboard does not render on mobile",
    "When will-change is set, the layer flickers",
    "When are two tabs open the state desyncs",
    "Who is online widget crashes",
    "What is-odd returns for negative numbers is wrong",
    "How to Contribute page 404s",
  ])("keeps ordinary title: %s (#427)", (title) => {
    expect(nonActionableReason(item(title))).toBeNull();
  });

  it.each([
    "How to use this with webpack 5",
    "How many workers should I configure",
    "How does the cache get invalidated",
    "Why isn't the plugin loaded",
    "Why is not my config picked up",
    "What is the recommended way to test hooks",
    "What’s the difference between build and bundle",
    "Which version should I install",
    "Where can I find the changelog",
    "When will v3 be released?",
    "When will the next version be released",
    "Where are these options documented",
    "Who can review my change?",
    "How to link the docs page to a component",
    "Have you considered using Rust",
    "Do you support Windows ARM",
    "这个配置怎么用？",
    "هل يدعم هذا ويندوز؟",
  ])("drops question title: %s (#427)", (title) => {
    expect(nonActionableReason(item(title))).toBe("question titles");
  });

  it.each([
    "good first issue",
    "Good-First-Issue",
    "status: help wanted",
    "contributions welcome",
    "hacktoberfest",
  ])("keeps a ?-ending title labelled %s (#427)", (label) => {
    const titled = (title: string) => nonActionableReason(item(title, [label]));
    expect(titled("logan")).toBe("short titles");
    expect(titled("Support for Python 3.14?")).toBeNull();
    expect(titled("How do I configure the output")).toBe("question titles");
    expect(titled("Dependency Dashboard")).toBe("dependency dashboards");
  });

  it("drops dependency dashboards, which the word count used to catch (#427)", () => {
    expect(nonActionableReason(item("Dependency Dashboard"))).toBe(
      "dependency dashboards",
    );
  });

  it("keeps ordinary change requests", () => {
    expect(isNonActionableIssue(item("Add retry to client", ["bug"]))).toBe(
      false,
    );
    expect(
      isNonActionableIssue(
        item("CLI --version prints unknown after npm install"),
      ),
    ).toBe(false);
  });

  describe("labelsOnly (complexIssues)", () => {
    it("keeps a question-shaped title", () => {
      const q = item("Should the exporter stream?");
      expect(isNonActionableIssue(q, { labelsOnly: true })).toBe(false);
      // The same title without the option is still dropped
      expect(isNonActionableIssue(q)).toBe(true);
      expect(isNonActionableIssue(q, { labelsOnly: false })).toBe(true);
      expect(
        isNonActionableIssue(item("How do I configure the output format"), {
          labelsOnly: true,
        }),
      ).toBe(false);
    });

    it("keeps a one-word title", () => {
      expect(
        isNonActionableIssue(item("Streaming"), { labelsOnly: true }),
      ).toBe(false);
      expect(isNonActionableIssue(item("Streaming"))).toBe(true);
    });

    it("still drops question/discussion/support labels", () => {
      expect(
        isNonActionableIssue(item("Add retry to client", ["question"]), {
          labelsOnly: true,
        }),
      ).toBe(true);
      expect(
        isNonActionableIssue(item("Should the exporter stream?", ["bug"]), {
          labelsOnly: true,
        }),
      ).toBe(false);
    });
  });
});

describe("isLabelFarming", () => {
  it("returns false for items with no labels", () => {
    expect(isLabelFarming(makeItem())).toBe(false);
    expect(isLabelFarming(makeItem({ labels: [] }))).toBe(false);
  });

  it("returns false for fewer than 5 beginner labels", () => {
    const labels = [
      "good first issue",
      "hacktoberfest",
      "easy",
      "beginner",
    ].map((n) => ({ name: n }));
    expect(isLabelFarming(makeItem({ labels }))).toBe(false);
  });

  it("returns true for 5 or more beginner labels", () => {
    const labels = [
      "good first issue",
      "hacktoberfest",
      "easy",
      "beginner",
      "newbie",
    ].map((n) => ({ name: n }));
    expect(isLabelFarming(makeItem({ labels }))).toBe(true);
  });

  it("is case-insensitive", () => {
    const labels = [
      "Good First Issue",
      "HACKTOBERFEST",
      "Easy",
      "Beginner",
      "NEWBIE",
    ].map((n) => ({ name: n }));
    expect(isLabelFarming(makeItem({ labels }))).toBe(true);
  });

  it("only counts beginner labels, not others", () => {
    const labels = [
      "good first issue",
      "hacktoberfest",
      "bug",
      "enhancement",
      "help wanted",
    ].map((n) => ({
      name: n,
    }));
    expect(isLabelFarming(makeItem({ labels }))).toBe(false);
  });

  it("BEGINNER_LABELS set has expected entries", () => {
    expect(BEGINNER_LABELS.size).toBeGreaterThanOrEqual(10);
    expect(BEGINNER_LABELS.has("good first issue")).toBe(true);
    expect(BEGINNER_LABELS.has("hacktoberfest")).toBe(true);
  });
});

describe("hasTemplatedTitle", () => {
  it("returns false for empty/null titles", () => {
    expect(hasTemplatedTitle("")).toBe(false);
  });

  it("detects templated titles with category nouns + number", () => {
    expect(hasTemplatedTitle("Add Trivia Question 61")).toBe(true);
    expect(hasTemplatedTitle("Create Entry #5")).toBe(true);
    expect(hasTemplatedTitle("Solve Problem 42")).toBe(true);
    expect(hasTemplatedTitle("Add code snippet 10")).toBe(true);
    expect(hasTemplatedTitle("New Challenge 3")).toBe(true);
  });

  it("does not flag legitimate titles", () => {
    expect(hasTemplatedTitle("Add support for Python 3")).toBe(false);
    expect(hasTemplatedTitle("Implement RFC 7231")).toBe(false);
    expect(hasTemplatedTitle("Fix bug in login flow")).toBe(false);
    expect(hasTemplatedTitle("Update dependencies to latest versions")).toBe(
      false,
    );
  });

  it("is case-insensitive", () => {
    expect(hasTemplatedTitle("ADD TRIVIA QUESTION 100")).toBe(true);
    expect(hasTemplatedTitle("add trivia question 100")).toBe(true);
  });
});

describe("detectLabelFarmingRepos", () => {
  it("returns empty set for empty input", () => {
    expect(detectLabelFarmingRepos([]).size).toBe(0);
  });

  it("flags repos with a single issue that has 5+ beginner labels", () => {
    const items = [
      makeItem({
        repository_url: "https://api.github.com/repos/spam/repo",
        labels: [
          "good first issue",
          "hacktoberfest",
          "easy",
          "beginner",
          "newbie",
        ].map((n) => ({ name: n })),
      }),
    ];
    const spamRepos = detectLabelFarmingRepos(items);
    expect(spamRepos.has("spam/repo")).toBe(true);
  });

  it("flags repos with 3+ templated-title issues", () => {
    const items = [
      makeItem({
        repository_url: "https://api.github.com/repos/spam/repo",
        title: "Add Question 1",
      }),
      makeItem({
        repository_url: "https://api.github.com/repos/spam/repo",
        title: "Add Question 2",
      }),
      makeItem({
        repository_url: "https://api.github.com/repos/spam/repo",
        title: "Add Question 3",
      }),
    ];
    const spamRepos = detectLabelFarmingRepos(items);
    expect(spamRepos.has("spam/repo")).toBe(true);
  });

  it("does not flag repos with only 2 templated-title issues", () => {
    const items = [
      makeItem({
        repository_url: "https://api.github.com/repos/ok/repo",
        title: "Add Question 1",
      }),
      makeItem({
        repository_url: "https://api.github.com/repos/ok/repo",
        title: "Add Question 2",
      }),
    ];
    const spamRepos = detectLabelFarmingRepos(items);
    expect(spamRepos.has("ok/repo")).toBe(false);
  });

  it("does not flag legitimate repos", () => {
    const items = [
      makeItem({
        repository_url: "https://api.github.com/repos/good/repo",
        title: "Fix memory leak in parser",
        labels: [{ name: "bug" }, { name: "good first issue" }],
      }),
    ];
    const spamRepos = detectLabelFarmingRepos(items);
    expect(spamRepos.size).toBe(0);
  });

  it("separates repos correctly", () => {
    const items = [
      makeItem({
        repository_url: "https://api.github.com/repos/spam/repo",
        labels: [
          "good first issue",
          "hacktoberfest",
          "easy",
          "beginner",
          "newbie",
        ].map((n) => ({ name: n })),
      }),
      makeItem({
        repository_url: "https://api.github.com/repos/legit/repo",
        title: "Fix a real bug",
        labels: [{ name: "bug" }],
      }),
    ];
    const spamRepos = detectLabelFarmingRepos(items);
    expect(spamRepos.has("spam/repo")).toBe(true);
    expect(spamRepos.has("legit/repo")).toBe(false);
  });

  it("flags repo via label farming even if templated-title count is below threshold", () => {
    // First item triggers label farming (5+ beginner labels) and has a templated title.
    // The `continue` in detectLabelFarmingRepos skips the templated-title count for this item.
    // The repo is still flagged because label farming is a strong signal.
    const items = [
      makeItem({
        repository_url: "https://api.github.com/repos/tricky/repo",
        title: "Add Question 1",
        labels: [
          "good first issue",
          "hacktoberfest",
          "easy",
          "beginner",
          "newbie",
        ].map((n) => ({ name: n })),
      }),
      makeItem({
        repository_url: "https://api.github.com/repos/tricky/repo",
        title: "Add Question 2",
      }),
    ];
    const spamRepos = detectLabelFarmingRepos(items);
    expect(spamRepos.has("tricky/repo")).toBe(true);
  });
});

describe("applyPerRepoCap", () => {
  function makeCandidate(repo: string, id: number) {
    return { issue: { repo }, id };
  }

  it("returns all candidates when under cap", () => {
    const candidates = [makeCandidate("a/b", 1), makeCandidate("c/d", 2)];
    const result = applyPerRepoCap(candidates, 2);
    expect(result).toHaveLength(2);
  });

  it("caps per-repo count", () => {
    const candidates = [
      makeCandidate("a/b", 1),
      makeCandidate("a/b", 2),
      makeCandidate("a/b", 3),
      makeCandidate("c/d", 4),
    ];
    const result = applyPerRepoCap(candidates, 2);
    expect(result).toHaveLength(3);
    expect(result.map((c) => c.id)).toEqual([1, 2, 4]);
  });

  it("preserves order", () => {
    const candidates = [
      makeCandidate("a/b", 1),
      makeCandidate("c/d", 2),
      makeCandidate("a/b", 3),
    ];
    const result = applyPerRepoCap(candidates, 1);
    expect(result.map((c) => c.id)).toEqual([1, 2]);
  });

  it("handles empty input", () => {
    expect(applyPerRepoCap([], 5)).toEqual([]);
  });

  it("handles maxPerRepo of 0", () => {
    const candidates = [makeCandidate("a/b", 1)];
    expect(applyPerRepoCap(candidates, 0)).toEqual([]);
  });

  it("preserves original object references", () => {
    const c1 = makeCandidate("a/b", 1);
    const c2 = makeCandidate("c/d", 2);
    const result = applyPerRepoCap([c1, c2], 5);
    expect(result[0]).toBe(c1);
    expect(result[1]).toBe(c2);
  });
});
