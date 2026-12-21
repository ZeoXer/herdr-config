# herdr-config

我的 Herdr 桌面 app mods，包含在開發過程中常用到的一些實用小工具。

| Mod | 快捷鍵 | 做什麼 |
|---|---|---|
| `docker-quick` | ⌘⇧D | 彈出視窗搜尋 container：Enter 看 log、⌘E 開 shell、⌘S 啟動/停止、⌘R 重啟、⌘O 開完整的 docker-dash |
| `docker-logs` | （由 docker-quick 開啟） | 以分頁顯示 container log，stack trace 合併成一筆，可點選、多選、⌘C 複製，可切換自動換行 |
| `docker-watch` | （背景執行） | container crash、OOM、unhealthy 時跳通知，點通知直接開 log；手動 stop/restart 不會通知 |
| `git-links` | ⌘⇧G | 依目前 pane 所在的 git repo，一鍵打開 repo / branch / 資料夾 / commit / PR / issues / CI 網頁；支援 GitHub、GitLab、Bitbucket、Gitea |
| `calendar` | ⌘⇧C | 大型彈出行事曆：日 / 週 / 月檢視，讀取 Mac 上所有行事曆（Google、iCloud、Exchange，在「網際網路帳號」加入即可）。重疊活動並排、目前時間紅線、可點日曆標籤隱藏某個日曆；點活動看時間、地點、參加者、備註，Google Meet / Zoom / Teams 一鍵加入、在行事曆 App 中打開。←/→ 移動、t 今天、d/w/m 切換檢視、j 加入下一個會議、s 切換週日 / 週一開始 |
| `mobile-preview` | ⌘⇧E | 彈出視窗選取 berth 部署的前端專案（與 local dev server）：Enter 開啟具真實裝置外框的原生透明浮動預覽窗（10 種裝置：iPhone SE / 17 Pro / 17 Pro Max、Galaxy S25、Pixel 8、iPad mini / Air 11″ / Pro 13″、MacBook Air 13″、1080p 桌機；關閉時自動 focus 回 Herdr）、1~9、0 切換裝置、⌘R 旋轉橫直向 |
| `agent-usage` | （側邊欄區塊） | 顯示 agent 剩餘用量：Claude 訂閱的 5 小時 / 7 天額度剩餘 % 與重置倒數、每個 Claude agent 的 context 剩餘；Codex 的方案額度；Antigravity 各模型群組（Gemini、Claude/GPT）的 5 小時 / 每週額度。每個 provider 和 agent 都有原生 icon，點 agent 跳過去 |
| `file-preview` | ⌘ 點終端機裡的檔案路徑 | 置中彈出視窗預覽檔案：圖片（PNG / JPEG / GIF / SVG / HEIC / WebP / RAW…，可縮放）、PDF（←/→ 翻頁）、影音與 Office / iWork 文件（Quick Look 預覽圖，空白鍵開原生 Quick Look）。Markdown、程式碼、CSV 也能預覽（用 `preview.sh <檔案>` 開），但 ⌘ 點這些仍照原本方式開啟。⌘O 用預設 App 開、⌘R 在 Finder 顯示、⌘C 複製路徑 |
| `deploy` | ⌘⇧U | 部署目前分頁所在的專案：顯示 git 狀態（commit、落後/超前、還沒 commit 的檔案）和這個專案的部署目標，L 切換要不要包含本機修改（不包含就先暫存、部署完放回）、P 先拉最新、D 只檢查不部署，↵ 在新分頁跑部署、結束時跳系統通知。每個專案怎麼部署寫在 `~/.config/herdr-app/deploy.json`（E 打開）；沒寫的會從 `package.json` 的 deploy 指令、wrangler、fly 猜，猜的要按兩次 ↵（S 存進設定檔）。放回修改有衝突時會停下來，不會自己合併 |
| `jira` | ⌘⇧J | 看 Jira 單、改單、開單：左邊是我的 / 全部 / 各專案的清單，右邊是內容和留言。S 改狀態、C 留言、A 負責人、P 優先級、D 到期日、N 開單或子任務；↵ 選 Claude / Codex / Antigravity，在專案資料夾開新分頁把單交給它，並轉成進行中。網頁授權或 API token 登入，可以切換多個帳號，憑證存在 macOS 鑰匙圈 |
| `help-plus` | ⌘/ | 所有快捷鍵一覽：上面是每個 mod 的開啟鍵與 mod 內快捷鍵，下面是 keys.json 其餘的 Herdr 快捷鍵（中文說明、分組），打字篩選。在任一 mod 裡按 `?` 只看那個 mod 的清單，Esc 回到原本的畫面 |
| `preview-render/` | （由 file-preview 呼叫） | Swift 小工具：用 ImageIO / PDFKit / Quick Look 把檔案轉成 PNG 並快取在 `~/.config/herdr-app/preview-cache` |
| `calendar-helper/` | （由 calendar 呼叫） | Swift + EventKit 寫的小 app（HerdrCalendar.app），用 `open` 啟動，讓 macOS 以它自己的名義要求行事曆權限（Herdr.app 沒有宣告行事曆用途），把活動輸出成 JSON |
| `device-preview/` | Enter（從 mobile-preview） | Swift + WKWebView 寫的透明裝置外框預覽器：金屬邊框、玻璃反光、實體按鍵，模擬 Dynamic Island、打孔鏡頭、Touch ID、MacBook 劉海與選單列、桌機螢幕支架；iPhone / Android / iPad / Mac 各送對應的 User-Agent；`--list` 列出裝置、`--snapshot out.png` 不開視窗直接輸出外框圖，支援 `*.localhost` 與即切裝置 |
| `docker-dash/` | ⌘O（從 docker-quick） | Go + Bubble Tea 寫的 Docker TUI：containers / images / volumes / networks、compose 分組、CPU/MEM、prune |

需求：macOS 上的 Herdr app、Docker、Go 1.27+（編譯 docker-dash 用）。mobile-preview 需要 `berth` 在 PATH 上（例如 `~/.local/bin/berth`），或用環境變數 `BERTH_BIN` 指定位置；找不到時仍會列出本機 dev server。

## 安裝

```sh
git clone https://github.com/ZeoXer/herdr-config ~/herdr-config
cd ~/herdr-config
./install.sh                 # 全部 mod，並編譯 docker-dash
./install.sh git-links       # 只裝指定的 mod
```

`install.sh` 會把 `mods/<name>` 用 symlink 接到 `~/.config/herdr-app/mods/<name>`。Herdr 會 hot reload，不用重開。原本已有的同名資料夾會改名成 `.bak-<時間>`。

repo 可以 clone 在任何位置。如果之後搬動了 repo，symlink 會斷掉，在新位置重跑一次 `./install.sh` 就會重新接上。

然後在 `~/.config/herdr-app/keys.json` 的 `"global"` 加上想要的快捷鍵：

```json
"cmd-shift-d": "mod.open:docker-quick",
"cmd-shift-g": "mod.open:git-links",
"cmd-shift-c": "mod.open:calendar",
"cmd-shift-u": "mod.open:deploy",
"cmd-shift-j": "mod.open:jira",
"cmd-/": "mod.open:help-plus"
```

（內建的 Herdr 說明可以改綁到別的鍵，例如 `"cmd-shift-/": "app.help"`。）

### 新增 mod 的快捷鍵說明

在 mod 資料夾放一個 `hotkeys.json`，help-plus 就會自動列出來，開啟鍵從 keys.json 讀：

```json
{ "title": "Docker 快速操作", "about": "找一個 container 並對它做事",
  "keys": [["↵", "看日誌"], ["⌘E", "開 shell"], ["?", "這份清單"]] }
```

mod 裡要支援 `?`，就在 `on_key_down` 開 `openOverlay({ mod: "help-plus", kind: "dialog", width: 760, height: 0.86, props: { mod: "<名稱>", back: "<名稱>" } })` 並關掉自己（可參考 `docker-quick/main.js` 的 `showKeys`）。

calendar 第一次讀取時，macOS 會詢問「Herdr Calendar」能否存取行事曆，按允許即可；之後可以在 系統設定 › 隱私權與安全性 › 行事曆 管理。

### deploy 的設定檔

`~/.config/herdr-app/deploy.json`，每個專案一筆，用 `path` 對到目前分頁所在的資料夾（取最深的那個）。在彈出視窗按 E 會打開它，第一次會先建一份附說明的空檔：

```json
{
  "my-app": {
    "path": "~/code/my-app",
    "targets": [
      {
        "name": "網站 → my-app.pages.dev",
        "run": "node scripts/deploy.mjs web",
        "dryRun": "node scripts/deploy.mjs web --dry-run",
        "url": "https://my-app.pages.dev",
        "confirm": "會蓋掉線上現在的版本",
        "status": "curl -s https://my-app.pages.dev/ | sed -n 's:.*<title>\\(.*\\)</title>.*:\\1:p'"
      }
    ]
  }
}
```

只有 `run` 是必填。`dryRun` 有給才出現 D；`includeLocal: true` 讓這個目標預設包含本機修改；`confirm` 部署前再問一次；`status` 的第一行輸出顯示在目標下面；`cwd` 是在專案裡的子資料夾執行。部署由 `mods/deploy/run.sh` 在新分頁執行，目前只支援 macOS 和 Linux（要有 bash）。

### jira 的登入和設定

第一次開啟時選登入方式（需要 macOS 和 PATH 上的 node）：

- **API token**：在 [Atlassian 帳號設定](https://id.atlassian.com/manage-profile/security/api-tokens) 建一個，貼上 Email 和 token。
- **網頁授權**：在 [開發者網站](https://developer.atlassian.com/console/myapps/) 建一個 OAuth 2.0 app（只要一次），Jira API 勾 `read:jira-work`、`write:jira-work`、`read:jira-user`，Callback URL 填 `http://localhost:47823/callback`。

憑證只存在鑰匙圈（服務名稱 `herdr-jira`）。帳號清單和每個專案的資料夾在 `~/.config/herdr-app/jira.json`，在 mod 裡按 U 和 F 修改；按 G 可以只看一個專案。交給 AI 時，每個登入過的 Claude 帳號（`~/.claude` 和用 `CLAUDE_CONFIG_DIR` 指定的 `~/.claude-<名稱>`）各列一行，每個專案會記住上次選的。測試：`node --test mods/jira/text.test.mjs`。

### docker-watch 要放進 layout

`docker-watch` 是不可見的浮動區塊，需要在你使用的 layout（`~/.config/herdr-app/layouts/*.json`）最外層的 `floating` 裡加上：

```json
"floating": [
  { "id": "docker-watch", "content": { "mod": "docker-watch" }, "edge": "bottom", "align": "end" }
]
```

內建 layout 會被 Herdr 更新覆蓋，請先複製一份再改：`herdr-app do layout.clone '{"name":"main","as":"my-main"}'`。

### agent-usage 要接上 status line 並放進 layout

Claude 的額度與 context 資料來自 Claude Code 的 status line 輸入，Antigravity 的各 agent context 剩餘則來自 `agy` 的 status line 輸入。在 `~/.claude/settings.json` 加上：

```json
"statusLine": { "type": "command", "command": "sh ~/herdr-config/mods/agent-usage/claude-statusline.sh" }
```

在 `~/.gemini/antigravity-cli/settings.json` 加上：

```json
"statusLine": { "type": "command", "command": "sh ~/herdr-config/mods/agent-usage/claude-statusline.sh --provider agy", "stack_with_default": true }
```

它會把資料寫到 `~/.cache/herdr-agent-usage/<claude|agy>/`，Claude 照常印出一行 status（`Opus · ctx 37% · 5h 23% · 7d 41%`），`agy` 則附加一行 `ctx 37%`（設定環境變數 `AGENT_USAGE_QUIET=1` 可不額外印出）。原本已有 status line 的話，把那個指令放進環境變數 `AGENT_USAGE_NEXT`，畫面上就會顯示原本的。資料在每次回應時更新，所以閒置太久會顯示「X ago」。Codex 則直接讀 `~/.codex/sessions` 最新的 log；Antigravity 的模型額度執行 `agy -p /usage --output-format json`（不呼叫模型、不耗 token，依活躍度每 20 秒～3 分鐘一次），兩者都不用設定。

再在 layout 的側邊欄（例如 `sidebar-lists` column）加一個 block：

```json
{ "id": "usage", "type": "block", "content": { "mod": "agent-usage" }, "size": { "weight": 1 }, "min": 120 }
```

### docker-dash 設定（選用）

```sh
mkdir -p ~/.config/docker-dash && cp docker-dash/config.example.toml ~/.config/docker-dash/config.toml
```

