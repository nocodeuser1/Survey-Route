---
description: Always commit and push completed, verified changes to main automatically without asking for approval.
---

# Git Push Workflow

- **Always push automatically:** After completing and verifying code changes (tests/typecheck/build as appropriate), commit and push directly to `main` without asking the user for approval first.
- **Sync before pushing:** Fetch `origin` and ensure the branch is up to date with `origin/main` before pushing (never force-push).
- **Stage only task-scoped changes:** Inspect `git status` / `git diff` and commit only the files/hunks belonging to the current task — leave unrelated uncommitted working-tree changes untouched.
- **Commit message prefix:** Prefix commit messages with `[antigravity]` (e.g., `[antigravity] feat: ...` or `[antigravity] fix: ...`).
