# 10chat

讓沒有 LINE 的朋友，點一個連結就能跟你用文字即時聊天。朋友不用註冊，也不用安裝。

## 怎麼用

1. 打開你的網址，用管理密碼登入，填上朋友看到的名字。
2. 按「新增朋友」→「用簡訊傳給他」，選他的電話號碼送出。
3. 他點開連結就能聊，什麼都不用設定。下次點同一個連結就能繼續。
4. 他不在線上、還沒看到你的訊息時，輸入框上方會出現「傳簡訊提醒」，按一下就能叫他來看。

你在手機和電腦都能登入，對話會同步。

## 架設（用手機也能完成）

需要 GitHub 帳號和免費的 Cloudflare 帳號。

1. 把這個資料夾放到一個**公開**的 GitHub repo。程式碼裡沒有密碼，也沒有對話內容。
2. 用瀏覽器打開下面的網址：
   `https://deploy.workers.cloudflare.com/?url=https://github.com/Lu2527/10chat`
3. 登入 Cloudflare。它會在你的 GitHub 另外建一份副本，如果說名稱重複，就改成 `10chat-live`。看到 `OWNER_PASSWORD` 時，填一組**至少 10 個字、沒在別處用過**的密碼。
4. 按部署。完成後會拿到一個結尾是 `.workers.dev` 的網址，那就是你的入口。

用電腦架設（要先裝 Node.js 22 以上）：

```bash
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put OWNER_PASSWORD
```

## 通知

| 裝置 | 怎麼收到通知 |
| --- | --- |
| Android（Chrome） | 按聊天畫面上方的「開啟」 |
| 電腦（Chrome、Edge、Firefox） | 按聊天畫面上方的「開啟」 |
| iPhone、iPad | 網頁開著時訊息會即時出現。關掉後不會跳通知，除非先在 Safari 按「分享」→「加入主畫面」，這是 Apple 的限制。朋友不想設定的話，改用「傳簡訊提醒」 |

正在看聊天畫面的那台裝置不會跳通知，其他裝置會。

## 隱私與限制

- **連結就是鑰匙。** 拿到連結的人都能看到那位朋友的對話，也能用他的身分說話。外流時用「換新連結」，舊的會立刻失效。
- **不是端對端加密。** 傳輸過程有加密，但對話以可讀的形式存在你自己的 Cloudflare 帳號裡。密碼、證件號碼、病人資料不要用這個傳。
- 只能傳文字，每則最多 4000 字。沒有圖片、語音、通話和收回訊息。
- 對話會一直保留，直到你按「刪除朋友和全部對話」。
- 免費方案每天有用量上限，超過時當天會暫停服務，不會自動收費。幾位朋友聊天用不到那麼多。

## 忘記密碼

到 Cloudflare 的 Workers & Pages → 你的專案 → Settings → Variables and Secrets，改掉 `OWNER_PASSWORD`。所有已登入的裝置都會被登出，對話不受影響。

## 程式結構

- `src/worker.js`：登入、連線、訊息保存
- `src/push.js`：推播通知
- `public/`：聊天畫面
- `test/server.test.mjs`：伺服器測試，用 `npm test` 執行
