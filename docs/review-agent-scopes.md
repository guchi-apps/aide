### 全体レビュー中継の接続権限（#657）

issue-deck中継の読み取り3ツール（`list_release_candidates`・`get_release_candidate`・`get_fix_status`）は `review-agent:read`、担当変更・停止再開・結果報告の6ツールは `review-agent:write` を要求します。AIDEのOAuthメタデータで両方を公開しますが、既存トークンへの自動付与は行いません。利用するクライアントは必要なスコープを明示して再認可してください。読み取り権限だけでは更新できず、別用途の権限も代用できません。中継先の専用トークンのリポジトリ制限・操作認可は引き続き適用されます。
