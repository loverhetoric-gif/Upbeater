-- 自動マージの予約に PR の題名を持たせる（マージを止めた理由を利用者に見せる時、どの PR か分かるようにするため）。
-- 書き込みは予約した時と、GitHub から PR を読んだ時だけ（定期処理では増えない）
ALTER TABLE auto_merges ADD COLUMN title TEXT;
