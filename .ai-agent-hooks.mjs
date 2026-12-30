// Keep Git hooks deterministic; invoke model review explicitly with `ai-agent-hooks run review`.
export default {
  artifactsDir: ".git/ai-agent-hooks/runs",
  hooks: {
    "pre-commit": {
      checks: [
        { id: "merge-conflict-markers", builtin: "merge-conflict-markers", required: true },
        { id: "suspicious-secrets", builtin: "suspicious-secrets", required: true }
      ]
    },
    "pre-push": {
      checks: [
        { id: "merge-conflict-markers", builtin: "merge-conflict-markers", required: true },
        { id: "mergeable-with-base", builtin: "mergeable-with-base", required: true },
        { id: "suspicious-secrets", builtin: "suspicious-secrets", required: true }
      ]
    },
    // No git event fires this name; it runs only via `ai-agent-hooks run review`. It diffs the branch against
    // its upstream, the same range the pre-push gate used to review.
    review: {
      checks: [
        {
          id: "codex-review",
          group: "sequential",
          required: true,
          timeoutSec: 900,
          audit: {
            runner: "codex-review",
            // Inherit model and reasoning settings from the installed Codex configuration.
            failOnSeverities: ["high", "critical"],
            prompt:
              "Review this change. Focus on correctness, regressions, security issues, missing tests, and production-readiness gaps. Try to REFUTE the change's own claims rather than confirm them: check that each thing the commit message says it fixes is actually fixed on every path, not just the one path the author looked at. Return concise findings only. If there are no findings, say 'No findings'."
          }
        }
      ]
    }
  }
};
