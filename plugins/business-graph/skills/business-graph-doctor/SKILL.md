---
name: business-graph-doctor
description: business-graph 本機 HTTP MCP 出現 ECONNREFUSED、Couldn't reconnect、連線中斷、傳輸故障或 project_path 遭拒時，執行 doctor 診斷服務和專案存取，並恢復可處理的連線故障。
---

# business-graph MCP doctor

遇到本機 business-graph MCP 連線故障或專案路徑遭拒時，在該 Git 專案內執行一次：

```powershell
node "${CLAUDE_PLUGIN_ROOT}/skills/business-graph-doctor/doctor.mjs"
```

若目前目錄不是目標專案，請在命令末尾傳入該專案的絕對路徑，含空白時加上引號。

自 0.4.0 起，後端由 Node.js 24.14 以上版本執行。升級後若啟動失敗，請確認 `headersHelper` 與服務設定中的後端執行檔指向 Node.js，後接 CLI 絕對路徑及 `serve`。保留原連接埠、工作區和憑證檔設定。請先停止舊服務，再啟動新版，避免兩種鎖定方式同時寫入同一份知識庫。

doctor 讀取 Claude Code 使用者層級 HTTP 設定，使用原啟動參數及權杖啟動已停止的 Windows 本機服務。已識別的程序若未監聽或持續回傳 HTTP 502／503，核對程序身分、啟動設定、權杖及連接埠後自動重啟一次。服務就緒後，doctor 會以 `business_lint` 驗證目標專案的存取權。

1. 恢復後，重試原本的唯讀呼叫一次。若客戶端仍斷線，請使用者在 Claude Code 執行 `/mcp` 重新連線。
2. 若中斷的是 `business_write`，先用 `business_explore` 確認該操作是否已寫入。模組化知識庫可查完整模組路徑（例如 `sales/refunds`）及節點標題。確認尚未寫入時才重送一次，新增時保留原 `module`，更新時沿用原位置並核對 `base_hash`。無法確認時回報寫入狀態未知。
3. 若 doctor 回報連接埠占用、程序身分不符、設定或權杖變更，回報具體診斷並結束此次修復。避免輸出權杖及完整設定。
4. 若服務拒絕專案路徑，回報 doctor 的診斷。應在實際管理服務的啟動設定中登記該專案，再重啟服務。若專案缺少 `.bgraph`，建立前先取得使用者同意。
5. 若查不到模組目錄內的節點，先確認執行中的 MCP 後端為 0.3.0 以上，且 `business_write` 的工具結構包含 `module`。舊版會忽略子目錄，請先更新後端並重新連線，避免在根目錄重建同名節點。
