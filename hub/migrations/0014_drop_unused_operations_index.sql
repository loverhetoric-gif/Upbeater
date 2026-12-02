-- operations_owner (owner_id, created_at) は、created_at で絞る・並べる問い合わせが無く、operations_owner_id (owner_id, id) が
-- 同じ用途（owner の新しい順 = id の降順）を満たしている。operations は 1 件の追加で索引の分だけ行が数えられる（D1 の書き込み行数）ので、使わない索引を外す。
DROP INDEX IF EXISTS operations_owner;
