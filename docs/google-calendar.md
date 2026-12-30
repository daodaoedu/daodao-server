# Google 日曆整合（#634）

## 部署與回復

1. 先準備 server Prisma 與 API 變更。storage 的 schema-sync-check.yml 使用固定 PR_SERVER_REF，開 storage PR 前改成已審查的 server commit，再檢查 storage 的 migration 編號是否與其他 PR 重疊。
2. 對既有 PostgreSQL 執行 storage 121_google_calendar.sql，新建環境用 schema/870_google_calendar.sql。保留三張新表，舊版 server 不會使用。回復時先退前端，再停止所有副本的同步並回退 server。不要刪除對應表或使用者的 Google 活動。
3. 在 Google Cloud 為日曆整合設定獨立的 Web OAuth client、啟用 Calendar API 並登記完整 HTTPS callback。將以下值放在 server 的受保護環境設定，禁止加入前端或記錄權杖。
   - GOOGLE_CALENDAR_CLIENT_ID、GOOGLE_CALENDAR_CLIENT_SECRET
   - GOOGLE_CALENDAR_REDIRECT_URI 為 API 網域下的 /api/v1/me/google-calendar/callback，須能收到原登入 cookie
   - GOOGLE_CALENDAR_ENCRYPTION_KEYS 為版本對應到 32 隨機位元組 base64 的 JSON 物件，GOOGLE_CALENDAR_ACTIVE_KEY_VERSION 為使用中的鍵名。輪替時保留可解密舊資料的版本。
   - FRONTEND_URL 為同環境的 Product origin。伺服器程序須可連 PostgreSQL 和 Google。每個程序最多同時處理 3 個帳戶，各需鎖定與獨立寫入的連線，連線池需額外預留 API 容量。
4. 部署 server 後檢查設定 API 與 Google 回呼，再部署 Product。驗證材料見 [#145](https://github.com/daodaoedu/daodao/issues/145) 與 [server #397](https://github.com/daodaoedu/daodao-server/issues/397)。上線前仍須完成適用的 Google 審查。

## 權限與 API（FR-003～005、009、014）

| 使用範圍 | 呼叫與限制 |
| --- | --- |
| openid、email | 授權碼配合 PKCE S256 與一次性 state，限同一會員 10 分鐘內使用。後端交換後向 UserInfo 確認 sub 和已驗證信箱。只保存以會員及 Google sub 綁定的 AES-256-GCM 加密 refresh token。 |
| calendar.calendarlist.readonly | CalendarList.list 只取選擇及識別自有日曆所需資料。主日曆須為 owner，次日曆另核對 dataOwner，排除委派管理。 |
| calendar.events.owned | Events.insert、get、patch、delete。只操作事前登記的隨機 ID，更新與刪除前核對私有標記及 ETag。不呼叫 Events.list。授權範圍本身不限定平台活動。 |

[Google Calendar scopes](https://developers.google.com/workspace/calendar/api/auth) · [CalendarList](https://developers.google.com/workspace/calendar/api/v3/reference/calendarList) · [OAuth web client](https://developers.google.com/identity/protocols/oauth2/web-server)

所有產品 API 以 /api/v1/me/google-calendar 為前綴。GET 取得狀態與可選日曆，POST /connect 要求 consent=true，GET /callback 結束後只導回設定頁並附成功或錯誤旗標。PATCH 一次變更 enabled 或 calendarId，POST /retry 重新排程，DELETE 解除連結（在帳戶鎖內）依序：以 refresh token 換 access token，刪除使用者 Google 日曆中尚未結束（含進行中）的島島活動，再向 Google 撤銷 refresh token（POST oauth2.googleapis.com/revoke，逾時 10 秒；invalid_token 視為已撤銷），最後刪除待授權狀態、連結與活動對應三張表。DELETE /api/v1/users/me 在刪除帳號的交易之前做同樣的活動刪除與撤銷，資料由 cascade 刪除。解密、換 token、刪活動或撤銷任一步失敗都只記錄使用者 ID、筆數與 HTTP 狀態碼（不記 token、email 或活動內容），不擋解除或刪除帳號。重新授權限相同 Google sub，改用其他帳戶需先解除連結。

## 同步與例外（FR-006～011、013）

- 每 5 秒檢查到期工作，滿批完成時 100 毫秒後續取。初次連結、恢復、切換與手動重試立即到期。成功後 120 秒再比對。每帳戶使用 PostgreSQL transaction advisory lock，取得鎖後重讀資料。暫停不操作事件。解除連結與刪除帳號沿用同步的安全刪除：只刪帶島島私有 marker 的活動，且以讀取時的 ETag 送 If-Match，使用者在讀取後修改（412）或 marker 不符的活動略過並記錄筆數；已結束的活動保留作為紀錄。刪除受單輪 60 秒上限約束，逾時的剩餘活動記為失敗。平台端對應隨後刪除，因此 Google 端刪除失敗或被略過的未結束活動，重新連結後會再建立一份。
- 依已加入的有效課程、時區與明確起訖選出進行中及未來聚會。沒有獨立聚會名稱欄位，使用活動顯示名稱與第 N 次聚會。編輯表單沒有時段 ID，先保留日期、起訖及規律群組相同的列，總筆數不變且同群組剩餘筆數相等時，按剩餘順序比對。混合增刪與改期可能換 ID。
- 先持久保存待建立 ID。若新增回應中斷，下次先查該 ID。所有新副本確認後才移除未結束的舊副本，舊日曆失權則保留對應並回報失敗。手動修改同步欄位會於下次比對更新。
- 首次失敗後依序等待 15、30、60 秒，第四次失敗停止排程並顯示重試。授權失效直接進入 reauth，停止同步直到重新授權。單次請求上限 10 秒，單輪同步限時 180 秒。5 分鐘為驗收目標，仍需實測佇列等待與 Google 配額。
- DEV 驗收須在兩個自有日曆、共享日曆和無關私人活動上，依 #634 TP-001～015 對照操作時間、平台與 Google 顯示、重載結果及事件 ID。測試紀錄不得附權杖或私人行程內容。

## 本機重播

僅對隔離的 PostgreSQL 16 測試容器執行。將容器埠映射至 127.0.0.1:56344，先以 storage 的 schema/*.sql 依檔名順序初始化 postgres 資料庫。以該庫為範本建立 sync_test，將 sync_test 中的 roles_id_seq 設成 roles.id 最大值，避免與 schema 預載角色衝突。兩組測試皆有主機與資料庫防護。

在 server 工作樹執行以下指令。兩個 URL 變數只指向上述本機容器，分別使用 postgres 與 sync_test 資料庫。

```bash
pnpm prisma:generate
pnpm schema:drift
pnpm exec jest --runInBand google-calendar-client.test google-calendar-sync.test cohort-schedule.test
RUN_GOOGLE_CALENDAR_PG=1 DATABASE_URL="$LOCAL_POSTGRES_URL" pnpm exec jest --config jest.pg.config.js --runInBand google-calendar.pg
RUN_CALENDAR_POSTGRES=1 DATABASE_URL="$LOCAL_SYNC_TEST_URL" pnpm exec jest --runInBand google-calendar-sync.postgres.test
```

最後兩組分別覆蓋 HTTP 與工作排程、聚會時間及參加資格。cookie 回呼案例使用真實加解密、資料庫與 Google 用戶端，攔截對 Google 的 HTTP 請求。Jest 的登入狀態使用測試替身。這些案例無法驗證 Google 正式授權或端到端時限。
