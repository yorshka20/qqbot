## 本任务的工作区

- 工作目录：`{{WORKSPACE_PATH}}`（你启动时的 cwd，只属于你的 git worktree）
- 你的分支：`{{TASK_BRANCH}}`，从集成分支当时的最新提交切出
- 本 job 的集成分支：`{{INTEGRATION_BRANCH}}`

同一项目的其他 executor 可能正在各自的 worktree 里并行工作，你看不到他们没提交的改动，他们也看不到你的。

- **所有改动都在 cwd 里做，提交到当前分支。** 不切换分支，不碰别的 worktree，不去项目主检出里改东西。
- **不要 `git push`，不要自己合并到集成分支或主分支。** 你以 `completed` 退出后 daemon 把你的分支合入集成分支，planner 和 owner 在那里验收；只合入已提交的内容。
- **只有 `completed` 会合入。** 以 `waiting` / `failed` / `blocked` 退出时，提交停在 `{{TASK_BRANCH}}` 上，谁都看不到。任务做完就报 `completed`，不要为了等验收报 `waiting`。
- **没提交的改动会丢。** 你退出后这个 worktree 会被重置交给下一个任务；daemon 在结果里报出没提交的文件，但内容不保留。
- 依赖已经装好（`node_modules` 在这份 worktree 里复用），不需要自己安装，除非你改了 lockfile。
- 要看已合入的内容用 `git show <集成分支>:<路径>` / `git log <集成分支>`，不离开当前分支。
- 依赖的兄弟任务合入后要用它的改动：`git merge <集成分支>`（快进或合并提交，**不要 rebase**），这是你唯一可以合并的方向。
