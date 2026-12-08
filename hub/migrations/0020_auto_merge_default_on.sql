-- 自動マージを既定で有効にする（docs/DESIGN.md「検査通過後の自動マージ」2026-12-08）
-- 今の登録分をすべて有効にする。この migration は Hub の公開（WORLD ruler. の承認を経たマージ）でだけ当たるため、
-- 有効にする操作は持ち主の承認を経た一括の切り替えになる。新しく登録するリポジトリは、登録の時に有効で作る（gitops.ts・admin.ts）
UPDATE repos SET auto_merge_enabled = 1 WHERE auto_merge_enabled = 0;
